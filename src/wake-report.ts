import { shortReport as short } from "./report-text";
import type { Charts } from "./agents";
import type { BrokerOrder, Intent } from "./broker";
import { terminal } from "./risk";
import type { verifyEvents } from "./event-news";
import type { Wake } from "./time";

const states = new Map([
  ["new", "nuovo"], ["accepted", "accettato"], ["pending_new", "in attesa di accettazione"],
  ["filled", "eseguito"], ["partially_filled", "eseguito in parte"], ["canceled", "annullato"],
  ["rejected", "respinto"], ["expired", "scaduto"], ["done_for_day", "terminato per oggi"],
  ["pending_cancel", "annullamento in corso"], ["replaced", "sostituito"],
]);

export const orderStatus = (status: string) => states.get(status) ?? status;

type Technical = { symbol: string; horizon: Charts["ideas"][number]["horizon"]; short: string };
type Event = ReturnType<typeof verifyEvents>[number];
type Outcome = { intent: Intent; observed?: BrokerOrder };
type Report = {
  entry: Wake;
  actualTime?: { date: string; time: string };
  assessment?: string;
  signalChecks?: { reason: string; symbol: string; strategy: string }[];
  simulated: boolean;
  outcomes: Outcome[];
  reasons: string[];
  active?: BrokerOrder[];
  activeError?: string;
  events: Event[];
  newsError?: string;
  charts: Technical[];
  technical: string[];
  session: string[];
  account: string[];
};

const side = (value: BrokerOrder["side"]) => value === "buy" ? "Acquisto" : "Vendita";
const quantity = new Intl.NumberFormat("it-IT", { maximumFractionDigits: 9 });
const show = (value: number | string) => quantity.format(Number(value));

function execution({ intent, observed }: Outcome, charts: Technical[], events: Event[]) {
  const { symbol, side: action, qty, reason } = intent.order;
  const order = observed?.symbol === symbol && observed.side === action ? observed : undefined;
  const filled = Number(order?.filled_qty);
  const validFill = order && Number.isFinite(filled) && filled >= 0 && filled <= Number(order.qty);
  const status = !order ? "invio tentato, esito non verificabile" : order.status === "rejected" ? "respinto dal broker" : `inviato · ${orderStatus(order.status)}`;
  const fill = !validFill ? "quantità eseguita non verificabile" : filled === 0 ? "0 eseguite" :
    `${action === "buy" ? "acquistato" : "venduto"}: ${show(filled)}`;
  const chart = charts.find(item => item.symbol === symbol);
  const news = events.find(item => item.symbols.includes(symbol));
  return [
    `• ${symbol} · ${side(action)} · richieste ${show(qty)} · ${status}, ${fill}`,
    `  Motivo: ${short(reason, 240)}`,
    ...(intent.submissionRejection ? [`  ${short(intent.submissionRejection, 180)}`] : []),
    ...(chart ? [`  Grafico (${chart.horizon}): ${short(chart.short, 200)}`] : []),
    ...(news ? [`  Notizia pertinente: ${short(news.title, 105)}`] : []),
  ];
}

function commonChecks(checks: NonNullable<Report["signalChecks"]>) {
  const counts = new Map<string, Set<string>>();
  for (const { reason, symbol, strategy } of checks) {
    const items = counts.get(reason) ?? new Set<string>();
    items.add(symbol + "/" + strategy);
    counts.set(reason, items);
  }
  return [...counts].sort((a,b) => b[1].size - a[1].size || a[0].localeCompare(b[0], "it"))
    .slice(0, 2).map(([reason, items]) => `• ${short(reason, 110)}: ${items.size} ${items.size === 1 ? "verifica" : "verifiche"}.`);
}

export function wakeReport({ entry, actualTime, simulated, outcomes, reasons, assessment, signalChecks = [], active, activeError, events, newsError, charts, technical, session, account }: Report) {
  const priority = (reason: string) => /^(Respinto|Limite di rischio|Revisione |Ingressi sospesi)/.test(reason) ? 1 : 0;
  const details = [...new Set(reasons)].filter(reason => reason !== assessment)
    .sort((a,b) => priority(b) - priority(a)).slice(0, 3).map(reason => `• ${short(reason, 240)}`);
  const checks = !outcomes.length ? commonChecks(signalChecks) : [];
  const open = active?.filter(order => !terminal.has(order.status));
  const [year, month, day] = (actualTime?.date ?? entry.date).split("-");
  return [
    `${day}/${month}/${year} · ${actualTime?.time ?? entry.slot} · Europe/Rome${simulated ? " · SIMULAZIONE" : ""}`,
    "",
    "Esito della sveglia",
    ...(outcomes.length ? [...outcomes.flatMap(order => execution(order, charts, events)), ...details] : [
      "Nessun ordine inviato.",
      ...(assessment ? [short(assessment, 260)] : []),
      ...(checks.length ? ["Filtri più frequenti (titolo × strategia)", ...checks] : []),
      ...(details.length ? details : !assessment && !checks.length ? ["Motivo preciso non disponibile."] : []),
    ]),
    "",
    ...(session.length ? ["Sessione USA", ...session, ""] : []),
    ...(technical.length ? ["Segnali da monitorare", ...technical.map(text => "• " + short(text, 280)), ""] : []),
    "Conto Paper",
    ...account,
    "",
    "Ordini Paper attivi",
    ...(open === undefined ? [`Ordini attivi non verificabili.${activeError ? ` ${short(activeError, 240)}` : ""}`] :
      open.length === 0 ? ["Nessun ordine attivo."] : open.map(order => [
        `• ${order.symbol} · ${side(order.side)} · ${orderStatus(order.status)}`,
        `eseguite ${show(order.filled_qty)}, residue ${show(Math.max(0, Number(order.qty) - Number(order.filled_qty)))}`,
        ...(order.limit_price ? [`limite ${show(order.limit_price)}`] : []),
        ...(order.stop_price ? [`stop ${show(order.stop_price)}`] : []),
      ].join(" · "))),
    "",
    "Notizie con possibile impatto Paper",
    ...(newsError ? [`Notizie non verificabili. ${short(newsError, 240)}`] :
      events.length === 0 ? ["Nessuna notizia rilevante."] : events.slice(0, 3).flatMap(item => [
        `• ${short(item.title, 160)} (${item.symbols.join(", ")})`,
        `  Pubblicazione ${item.published} · ${item.effectiveDate ? "evento " + item.effectiveDate + " · " : ""}${item.status}`,
        `  ${short(item.impact, 200)}`,
        ...(item.movement ? [`  ${short(item.movement, 250)}`] : []),
        `  ${item.link}`,
      ])),
  ].join("\n");
}
