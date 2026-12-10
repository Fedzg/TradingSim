import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enqueue, outboxId, type Message } from "../src/chat";
import { State } from "../src/state";
import { TelegramChannel } from "../src/telegram";

const roots:string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, {recursive:true, force:true}))); });
const longReason = "Dettaglio verificato. ".repeat(24)+"Ultima condizione da conservare.";
const stamp = "2026-12-10T18:00:00+00:00";
const url = "https://example.com/2026-12-10T18:00:00Z?a=1&b=2";
const samples: {kind:NonNullable<Message["kind"]>; text:string; first?:string; must:string[]; link?:boolean}[] = [
  {kind:"ordine", text:`NVDA · Acquisto · Alpaca Paper\nStato: eseguito.\nQuantità richiesta: 1.25. Quantità eseguita: 1.25.\nMotivo dell’ordine: ${longReason}\nID: prova`,
    first:"<b>Stato: eseguito.</b>",must:["NVDA · Acquisto · Alpaca Paper","Quantità richiesta: 1,25. Quantità eseguita: 1,25.","Ultima condizione da conservare.","ID: prova"]},
  {kind:"strategia", text:`Breakout confermato: SPY · orb · Alpaca IEX · candela ${stamp} · ingresso 709.33 · stop 708.11 · target 2R 711.77 · quantità 2 · perdita teorica 2.44 USD · RVOL 1.88`,
    first:"<b>Breakout confermato: SPY</b>",must:["Strategia: ORB","Fonte: Alpaca IEX","19:00 Roma","Ingresso: 709,33","Volume relativo: 1,88","Perdita teorica: 2,44 USD"]},
  {kind:"allarmi",text:`⚠ Notizie non aggiornate. Ultimo successo ${stamp}.\n⚠ Alpaca non verificato: controllare il feed.`,
    first:"• Notizie non aggiornate.",must:["19:00 Roma","\n\n• Alpaca non verificato: controllare il feed."]},
  {kind:"mercato",text:`XAU/USD · solo monitoraggio\nPossibile impatto: spread ampio, verificare il dato. ${url}`,
    first:"XAU/USD · solo monitoraggio",must:["\n\nPossibile impatto:", "spread ampio"],link:true},
  {kind:"watchlist",text:"XAU/USD · Metallo\nAggiunto alla watchlist. Solo monitoraggio.\nMotivo finale: divergenza verificata.",
    first:"<b>Aggiunto alla watchlist. Solo monitoraggio.</b>",must:["XAU/USD · Metallo","\n\nMotivo finale: divergenza verificata."]},
  {kind:"notizia",text:`fatto: Banca centrale (SPY). Reazione incerta. — Fonte, ${stamp}, ${url} · Evento 2026-12-10 · evento verificato.`,
    first:"fatto: Banca centrale",must:["\n\nEvento 2026-12-10 · evento verificato.","19:00 Roma","Fonte: Fonte"],link:true},
  {kind:"notizia-operativa",text:`Tassi USA\nStrumenti Paper da valutare: QQQ, SPY.\nPossibile impatto: ${longReason}\nFonte: Notizie, ${stamp}\n${url}\nAvviso informativo. Questo controllo non ha inviato ordini.`,
    first:"Tassi USA",must:["\n\nStrumenti Paper da valutare: QQQ, SPY.","Ultima condizione da conservare.","19:00 Roma","non ha inviato ordini"],link:true},
  {kind:"scenario-grafici",text:`Scenari tecnici. L’esito è incerto.\n\n↓ Possibile ribasso — TLT (15 minuti)\nMotivo: ${longReason}\nInvalidazione: chiude sopra supporto.\nIncertezza: volume scarso.\nChiusura ultima candela disponibile: 81,2 · 18:30 Roma · Alpaca IEX`,
    first:"Scenari tecnici. L’esito è incerto.",must:["<b>↓ Possibile ribasso — TLT (15 minuti)</b>","Ultima condizione da conservare.","Invalidazione: chiude sopra supporto.","Incertezza: volume scarso."]},
  {kind:"chiusura",text:"Seduta USA 2026-12-10 · chiusura 22:00 Roma\n\nOperazioni Paper della giornata\n• SPY · Acquisto · eseguito.\n\nConto e posizioni Paper\nNessuna posizione aperta.",
    first:"<b>Operazioni Paper della giornata</b>",must:["Seduta USA 2026-12-10","• SPY · Acquisto · eseguito.","<b>Conto e posizioni Paper</b>"]},
  {kind:"resoconto",text:"10/12/2026 · 16:02 · Europe/Rome\n\nEsito della sveglia\nNessun ordine inviato.\n\nFiltri d’ingresso\n• Volume relativo sotto soglia: SPY.",
    first:"<b>Esito della sveglia</b>",must:["16:02","Nessun ordine inviato.","<b>Filtri d’ingresso</b>","Volume relativo sotto soglia"]},
  {kind:"gold",text:`2026-12-10 · 12:30 Europe/Rome\n\nGOLD\nXAU/USD · Spot OTC · goldApi.dev · 4.430,50 USD · ora della quotazione non verificabile.\n\nNOTIZIE\n${url}\n\nPROSSIMO CONTROLLO\nControllare il livello a 4.450 USD.\n\nOPERAZIONI\nNessun ordine inviato: briefing informativo.`,
    first:"2026-12-10",must:["Solo informativo · nessun ordine previsto","ora della quotazione non verificabile","Controllare il livello a 4.450 USD."],link:true},
];

function fakeTelegram() {
  const payloads: {text:string; parse_mode?:string; link_preview_options?:{is_disabled:boolean}}[] = [];
  const channel = new TelegramChannel("0:fake","42", (async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body)));
    return Response.json({ok:true});
  }) as typeof fetch);
  return {channel,payloads};
}

test("tutti i tipi passano per enqueue e payload Telegram, con archivio e politica intatti", async () => {
  const root=await mkdtemp(join(tmpdir(),"ts-all-telegram-")); roots.push(root);
  const state=new State(root);
  const {channel,payloads}=fakeTelegram();
  for (const sample of samples) {
    await enqueue(state,"fixture",sample.kind,sample.text,"presentation");
    const message = (await state.read<Message>("outbox/"+outboxId(sample.kind,"presentation")+".json"))!;
    expect(message.text).toBe("run fixture\n"+sample.text);
    expect(message.deliveryStatus).toBe("LOCAL_ONLY");
    expect(message.notification).toBeUndefined();
    await channel.send(message,async () => {});
    const payload=payloads.at(-1)!;
    expect(payload.parse_mode).toBe("HTML");
    expect(payload.link_preview_options?.is_disabled).toBe(true);
    expect(payload.text.split("\n\n")[1]).toStartWith(sample.first!);
    for (const expected of sample.must) expect(payload.text).toContain(expected);
    if(sample.link) expect(payload.text).toContain('href="https://example.com/2026-12-10T18:00:00Z?a=1&amp;b=2"');
  }
  expect(payloads).toHaveLength(samples.length);
});

test("messaggio legacy o senza tipo: fallback sicuro e data Roma, senza HTML interpretato", async () => {
  const {channel,payloads}=fakeTelegram();
  const msg: Message={id:"legacy",text:`Stato: nessun ordine < da inviare.\nDati: ${stamp}\n${url}`};
  await channel.send(msg,async () => {});
  expect(payloads[0].text).toStartWith("<b>TradingSim</b>");
  expect(payloads[0].text).toContain("nessun ordine &lt; da inviare");
  expect(payloads[0].text).toContain("19:00 Roma");
  expect(payloads[0].text).toContain("2026-12-10T18:00:00Z?a=1&amp;b=2");
  expect(msg.telegramLayout).toBe(2);
  expect(msg.telegramPresentation).toBe(1);
});

test("ripresa già impaginata non riformatta il corpo archiviato, né cambia parse mode", async () => {
  const {channel,payloads}=fakeTelegram();
  const msg: Message={id:"legacy-retry",kind:"resoconto",text:"a".repeat(4100)+"\nTimestamp originale: "+stamp,
    partsSent:1,telegramLayout:2};
  await channel.send(msg,async () => {});
  expect(payloads).toHaveLength(1);
  expect(payloads[0].text).toStartWith("TradingSim · Resoconto (2/2)");
  expect(payloads[0].parse_mode).toBeUndefined();
  expect(payloads[0].text).toContain(stamp);
  expect(msg.mobileText).toBeUndefined();
});
