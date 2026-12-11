import {footer} from "./version";
import {mobileReport} from "./mobile-report";
import { PermanentDeliveryFailure, DeliveryUnknown, RetryDelivery, type Channel, type Message } from "./chat";

const titles = {
  strategia: "Strategia Paper",
  gold: "Oro, futures e macro",
  chiusura: "Chiusura USA",
  resoconto: "Resoconto",
  mercato: "Mercato da monitorare",
  notizia: "Notizia rilevante",
  "notizia-operativa": "Notizia con possibile impatto Paper",
  "scenario-grafici": "Scenari di rialzo e ribasso",
  ordine: "Ordine simulato",
  allarmi: "Allarmi",
  watchlist: "Watchlist",
};

const sections = new Set(["IN BREVE", "MERCATO", "INDICI", "FOREX", "CRIPTO", "NOTIZIE", "MOTIVAZIONE",
  "ESITO", "OPERAZIONI", "PERCHÉ", "PROSSIMO CONTROLLO", "POSIZIONI", "ORDINI", "SCENARI", "RISCHI", "Esito della sveglia", "Sessione USA", "Segnali da monitorare",
  "GOLD", "MATERIE PRIME", "FOREX E MACRO", "FONTI UFFICIALI", "Solo informativo · nessun ordine previsto", "Conto Paper", "Ordini Paper attivi", "Notizie con possibile impatto Paper", "Filtri d’ingresso", "Ordini bloccati prima dell’invio"]);
const modernSections = new Set(["Operazioni Paper della giornata", "Conto e posizioni Paper",
  "Decisioni e problemi registrati fino al riepilogo", "Aggiunto alla watchlist. Solo monitoraggio."]);
const resultLine = /^(Stato: |Breakout confermato: |Ingresso bloccato dai limiti|Approvato dal revisore: |Respinto dal revisore: |↑ Possibile rialzo|↓ Possibile ribasso)/u;
const escapeHtml=(value:string)=>value.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");

function splitTelegramText(text: string) {
  const limit = 3900;
  const parts: string[] = [];
  while (text.length > limit) {
    let end = text.lastIndexOf("\n", limit - 1) + 1;
    if (end < limit / 2) {
      end=0;
      const boundary=[...text.slice(0,limit).matchAll(/[.!?](?=\s)/gu)].at(-1);
      if(boundary) end=boundary.index!+1;
    }
    if (end === 0) {
      end = limit;
      const lastCodeUnit = text.charCodeAt(end - 1);
      if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) end--;
    }
    parts.push(text.slice(0, end));
    text = text.slice(end);
  }
  parts.push(text);
  return parts;
}

function replaceLegacyFooter(body: string, previous: string, current: string) {
  const parts = splitTelegramText(body+"\n\n"+previous);
  const last = parts.length - 1;
  if (!parts[last].endsWith(previous)) throw new DeliveryUnknown("Impaginazione Telegram precedente non verificabile.");
  parts[last] = parts[last].slice(0, -previous.length) + current;
  return parts;
}

function telegramParts(message: Message) {
  const body = message.mobileText ?? message.text;
  const current = footer(message.producer);
  if (!message.partsSent || message.telegramLayout === 2) {
    // The outbox persists this along with the next checkpoint or delivery failure.
    message.telegramLayout = 2;
    return splitTelegramText(body+"\n\n"+current);
  }
  const commit = message.producer?.commit;
  const short = commit?.slice(0, 7);
  const previous = !message.producer ? "Storico legacy · commit sconosciuto" :
    !short ? "TradingSim · build con commit sconosciuto" : "TradingSim · commit " + short;
  const parts = replaceLegacyFooter(body, previous, current);
  if (short) {
    // The original sender may have been running a different commit than the producer.
    // Resume only when both possible legacy footers give the same page boundaries.
    const alternate = replaceLegacyFooter(body, "Storico · commit precedente " + short, current);
    if (JSON.stringify(parts) !== JSON.stringify(alternate))
      throw new DeliveryUnknown("Impaginazione Telegram precedente non verificabile; nessun reinvio automatico.");
  }
  return parts;
}

type TelegramReply = { ok?: boolean; error_code?: number; parameters?: { retry_after?: number } };

export class TelegramChannel implements Channel {
  constructor(private token: string, private chatId: string, private request = fetch) {}

  async send(message: Message, checkpoint: (partsSent: number) => Promise<void>) {
    const header = message.kind && Object.hasOwn(titles, message.kind) ? `TradingSim · ${titles[message.kind]}` : "TradingSim";
    if (message.mobileText === undefined && !message.partsSent && message.telegramLayout === undefined) {
      // Legacy/direct messages without a stored mobile view can opt in before the
      // first page, but never regenerate a view for an existing retry/checkpoint.
      const fresh = mobileReport(message.kind, message.text);
      if (fresh && fresh !== message.text) {
        message.mobileText = fresh;
        message.telegramPresentation = 1;
      }
    }
    const parts = telegramParts(message);
    for (let i = message.partsSent ?? 0; i < parts.length; i++) {
      const page = parts.length > 1 ? ` (${i + 1}/${parts.length})` : "";
      const html=!!message.mobileText;
      const body=html ? parts[i].split("\n").map(line=>{
        const value=line.trim();
        if(value.startsWith("https://") && URL.canParse(value) && !/\s/.test(value)) return '<a href="'+escapeHtml(value)+'">Fonte · '+escapeHtml(new URL(value).hostname)+'</a>';
        const safe = escapeHtml(line);
        const highlighted = sections.has(value) ||
          (message.telegramPresentation === 1 && (modernSections.has(value) || resultLine.test(value)));
        return highlighted ? "<b>"+safe+"</b>" : safe;
      }).join("\n") : parts[i];
      await this.sendText((html?"<b>"+escapeHtml(header+page)+"</b>":header+page)+"\n\n"+body,html);
      await checkpoint(i + 1);
    }
  }

  private async sendText(text: string, html:boolean) {
    let response: Response;
    try {
      response = await this.request(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: this.chatId, text, ...(html?{parse_mode:"HTML"}:{}), link_preview_options: { is_disabled: true } }),
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new DeliveryUnknown("Esito Telegram incerto: risposta persa. Verificare la consegna.");
    }
    const reply = await response.json().catch(() => null) as TelegramReply | null;
    const code = response.ok ? reply?.error_code : response.status;
    if (code === 429) {
      const delay = reply?.parameters?.retry_after;
      const seconds = typeof delay === "number" && Number.isFinite(delay) && delay > 0 ? delay : 60;
      throw new RetryDelivery("Limite di invio Telegram raggiunto.", seconds);
    }
    if (!response.ok || reply?.ok !== true) {
      if (reply?.ok === false && typeof code === "number" && code >= 400 && code < 500) {
        throw new PermanentDeliveryFailure(`Telegram HTTP ${code}.`);
      }
      throw new DeliveryUnknown("Esito Telegram incerto: risposta non verificabile.");
    }
  }
}
