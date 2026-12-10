import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeBroker, type BrokerOrder, type Intent } from "../src/broker";
import { enqueue, outboxId } from "../src/chat";
import { flushNotifications, pollOrders, queueOrder } from "../src/notifications";
import { State } from "../src/state";
import { TelegramChannel } from "../src/telegram";
import { wakeReport } from "../src/wake-report";
import { wake } from "../src/time";
import { mobileReport } from "../src/mobile-report";

const roots: string[] = [];
const redact = (text: string) => text;
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "tradingsim-notify-"));
  roots.push(root);
  const state = new State(root);
  const sent: string[] = [];
  const deliver = (current = new State(root)) => flushNotifications(current, new TelegramChannel("0:fake", "42", (async (url, init) => {
    expect(String(url)).toEndWith("/sendMessage");
    sent.push(JSON.parse(String(init?.body)).text);
    return Response.json({ ok: true });
  }) as typeof fetch), redact);
  const poll = (current = new State(root)) => pollOrders(current, new FakeBroker(current), redact);
  return { state, sent, deliver, poll };
}

function records(symbol: string, side: "buy" | "sell", status: string, fills: string) {
  const id = `2026-11-21-1540-${symbol}-${side}`;
  const reason = side === "buy" ? "Segnale approvato sul trend." : "Stop obbligatorio al 3%.";
  const intent: Intent = { id, order: { symbol, side, qty: 5, reason }, limit: null, attemptedAt: "2026-11-21T14:40:00Z" };
  const order: BrokerOrder = { client_order_id: id, symbol, side, qty: "5", filled_qty: fills, status, limit_price: null };
  return { intent, order };
}

test("broker finto: acquisto accettato, più eseguiti parziali e vendita eseguita senza duplicati", async () => {
  const f = await fixture();
  const buy = records("SPY", "buy", "accepted", "0");
  const sell = records("QQQ", "sell", "filled", "5");
  for (const { intent } of [buy, sell]) await f.state.write(`intents/${intent.id}.json`, intent);
  await f.state.write("fake-broker.json", [buy.order, sell.order]);
  await Promise.all([f.poll(), queueOrder(f.state, buy.order, buy.intent, "broker finto", redact)]);
  await f.deliver();
  expect(f.sent).toHaveLength(2);
  expect(f.sent.find(x => x.includes("SPY"))).toContain("accettato, in attesa di esecuzione");
  expect(f.sent.find(x => x.includes("SPY"))).toContain("richiesta: 5. Quantità eseguita: 0");
  expect(f.sent.find(x => x.includes("SPY"))).toContain(buy.intent.order.reason);
  expect(f.sent.find(x => x.includes("QQQ"))).toContain("Vendita");
  expect(f.sent.find(x => x.includes("QQQ"))).toContain("Stato: eseguito.");
  expect(f.sent.find(x => x.includes("QQQ"))).toContain("richiesta: 5. Quantità eseguita: 5");
  expect(f.sent.find(x => x.includes("QQQ"))).toContain(sell.intent.order.reason);

  for (const filled_qty of ["1", "3"]) {
    await f.state.write("fake-broker.json", [{ ...buy.order, status: "partially_filled", filled_qty }, sell.order]);
    await f.poll();
    await f.deliver();
    await f.poll();
    await f.deliver();
    expect(f.sent.at(-1)).toContain(`eseguita: ${filled_qty}`);
    expect(f.sent.at(-1)).toContain("eseguito in parte");
  }
  await f.state.write("fake-broker.json", [{ ...buy.order, status: "filled", filled_qty: "5" }, sell.order]);
  await f.poll();
  await f.deliver();
  expect(f.sent).toHaveLength(5);
  expect(f.sent.at(-1)).toContain("Stato: eseguito.");
  expect((await new FakeBroker(f.state).orders()).length).toBe(2);
});

test("respinto, annullato e scaduto sono notificabili, un invio non confermato resta locale", async () => {
  const f = await fixture();
  const states = [["SPY", "rejected"], ["QQQ", "canceled"], ["IWM", "expired"], ["GLD", "pending_new"]];
  const orders: BrokerOrder[] = [];
  for (const [symbol, status] of states) {
    const { intent, order } = records(symbol, "buy", status, "0");
    await f.state.write(`intents/${intent.id}.json`, intent);
    orders.push(order);
  }
  await f.state.write("fake-broker.json", orders);
  await f.poll();
  await f.deliver();
  await f.poll();
  await f.deliver();
  expect(f.sent).toHaveLength(3);
  for (const status of ["respinto", "annullato", "scaduto"]) expect(f.sent.join("\n")).toContain(`Stato: ${status}.`);
  expect(f.sent.join("\n")).not.toContain("GLD");
});

test("la consegna filtra le code vecchie e nuove senza cancellare resoconti o bloccare gli ordini", async () => {
  const f = await fixture();
  for (const kind of ["notizia", "notizia-operativa", "scenario-grafici", "resoconto", "allarmi", "mercato", "watchlist"] as const) {
    await enqueue(f.state, "local", kind, `Locale: ${kind}`);
  }
  await f.state.write("outbox/000.json", { id: "000", kind: "resoconto", text: "Briefing preesistente", retryAt: "2099-01-01T00:00:00Z" });
  const { intent, order } = records("SPY", "buy", "accepted", "0");
  await f.state.write(`intents/${intent.id}.json`, intent);
  await enqueue(f.state, "legacy", "ordine", `SPY acquisto × 5\n${intent.id}: accettato (broker finto), eseguite 0/5.`,
    JSON.stringify([intent.id, order.status, Number(order.filled_qty)]));
  await f.deliver();
  await f.deliver();
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).toContain(intent.order.reason);
  expect(await f.state.list("outbox")).toHaveLength(9);
  expect(await f.state.read("outbox/000.json")).toMatchObject({ text: "Briefing preesistente" });
});

test("una risposta Telegram HTTP 200 senza esito esplicito non viene ritentata", async () => {
  const { state } = await fixture();
  await enqueue(state, "audit", "resoconto", "Risultato", "audit", "wake-report");
  let calls = 0;
  const channel = new TelegramChannel("0:fake", "42", (async () => {
    calls++;
    return Response.json({ result: { message_id: 1 } });
  }) as typeof fetch);
  await flushNotifications(state, channel, redact);
  await flushNotifications(new State(state.root), channel, redact);
  expect(calls).toBe(1);
  expect(await state.read(`outbox/${outboxId("resoconto", "audit")}.json`)).toMatchObject({
    deliveryStatus: "DELIVERY_UNKNOWN", attempts: 1,
  });
});

// Exercise the same Telegram payload path as production, without contacting Telegram.
test("Telegram rende leggibili le sezioni, protegge l’HTML e identifica la revisione senza ambiguità", async () => {
  const { producer } = await import("../src/version");
  const payloads: Array<{text: string; parse_mode?: string}> = [];
  const channel = new TelegramChannel("0:fake", "42", (async (_url, init) => {
    payloads.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  }) as typeof fetch);
  const mobileText = "ESITO\nNessun ordine Paper\n\nOPERAZIONI\nPrezzo < limite & rischio\nhttps://example.com/fonte";
  const message = { id: "verifica", kind: "resoconto" as const, text: mobileText, mobileText };
  await channel.send({...message, producer: {...producer, commit: null}}, async () => {});
  expect(payloads[0].parse_mode).toBe("HTML");
  expect(payloads[0].text).toContain("<b>TradingSim · Resoconto</b>");
  expect(payloads[0].text).toContain("<b>ESITO</b>\nNessun ordine Paper\n\n<b>OPERAZIONI</b>");
  expect(payloads[0].text).toContain("Prezzo &lt; limite &amp; rischio");
  expect(payloads[0].text).toContain('<a href="https://example.com/fonte">Fonte · example.com</a>');
  expect(payloads[0].text).toEndWith("Versione " + producer.version + " · revisione non registrata");
  await channel.send(message, async () => {});
  expect(payloads[1].text).toEndWith("Archivio · versione non registrata");
  const prior = "abcdef0123456789abcdef0123456789abcdef01";
  await channel.send({...message, producer:{...producer, commit: prior}}, async () => {});
  expect(payloads[2].text).toEndWith("Origine del messaggio: abcdef0");
});

test("esito del controllo: orario effettivo, cause aggregate e blocco distinto dal rifiuto del broker", () => {
  const base = { entry: wake("2026-12-10", "15:40"), actualTime: { date: "2026-12-10", time: "16:02" },
    simulated: false, outcomes: [], reasons: [], active: [], events: [], charts: [], technical: [], session: [], account: [] };
  const lowVolume = {code:"rvol_low", reason:"Volume relativo sotto soglia", actual:.82, required:">= 1,5×"};
  const rendered = wakeReport({...base, assessment: "Nessun segnale ha superato i filtri di ingresso.", signalChecks: [
    {symbol:"SPY", strategy:"orb", status:"rejected", reason:lowVolume.reason, filter:lowVolume},
    {symbol:"SPY", strategy:"resistance", status:"rejected", reason:lowVolume.reason, filter:lowVolume},
    {symbol:"QQQ", strategy:"orb", status:"rejected", reason:lowVolume.reason, filter:lowVolume},
    {symbol:"QQQ", strategy:"resistance", status:"signal", reason:"Filtro segnale superato"},
    {symbol:"NVDA", strategy:"orb", status:"not_evaluated", reason:"Non valutato: grafico non ricevuto"},
  ], entryBlocks: ["Respinto dal revisore QQQ buy: manca conferma"]});
  expect(rendered).toContain("10/12/2026 · 16:02 · Europe/Rome");
  expect(rendered).not.toContain("15:40");
  expect(rendered).toContain("Volume relativo sotto soglia (rilevato 0,82; serve >= 1,5×).");
  expect(rendered).toContain("SPY (ORB/resistenza) · QQQ (ORB)");
  expect(rendered).toContain("Filtro segnale superato\n  QQQ (resistenza)");
  expect(rendered).toContain("Non valutato: grafico non ricevuto\n  NVDA (ORB)");
  expect(rendered).toContain("Ordini bloccati prima dell’invio\n• Respinto dal revisore QQQ buy: manca conferma");
  const technical = wakeReport({...base, assessment: "Ingressi sospesi: notizie non aggiornate o non verificabili.",
    filterBlock:"Ingressi sospesi: notizie non aggiornate o non verificabili."});
  expect(technical).toContain("Nessun ordine inviato.\nIngressi sospesi: notizie non aggiornate o non verificabili.");
  expect(technical).not.toContain("Nessun segnale");
  const { intent, order } = records("SPY", "buy", "rejected", "0");
  const rejected = wakeReport({...base, outcomes: [{intent, observed:order}]});
  expect(rejected).toContain("respinto dal broker, 0 eseguite");
  expect(rejected).not.toContain("Nessun ordine inviato.");
});

test("briefing Oro: scopo in apertura, prezzi leggibili e incertezze intatte", async () => {
  const full = [
    "2026-12-10 · 12:30 Europe/Rome", "", "GOLD",
    "GC · COMEX · Yahoo GCZ26.CMX · 4.500,00 USD · 2026-12-10T11:19:00Z · ritardo 10 min · aperta secondo il feed",
    "XAU/USD · Spot OTC · goldApi.dev · 4.430,50 USD · risposta ricevuta 2026-12-10T11:29:00Z · ora della quotazione e freschezza non verificabili.",
    "", "FOREX E MACRO", "EUR/USD · Spot OTC · quotazione non verificabile · fonte indisponibile",
    "", "NOTIZIE", "• Federal Reserve · Fonte", "https://example.com/fed",
    "", "PROSSIMO CONTROLLO", "Verificare nuovi prezzi.", "", "OPERAZIONI", "Nessun ordine inviato: briefing informativo.",
  ].join("\n");
  const text = mobileReport("gold", full);
  expect(text.split("\n")[1]).toBe("Solo informativo · nessun ordine previsto");
  expect(text).toContain("• GC: 4.500,00 USD");
  expect(text).toContain("Yahoo GCZ26.CMX · COMEX");
  expect(text).toContain("ritardo 10 min · seduta aperta (feed)");
  expect(text).toContain("• XAU/USD: goldApi.dev · 4.430,50 USD");
  expect(text).toContain("ora della quotazione e freschezza non verificabili");
  expect(text).toContain("• EUR/USD: quotazione non verificabile · fonte indisponibile");
  expect(text).toContain("https://example.com/fed");
  expect(text).not.toContain("Nessun ordine inviato");
  expect(full).toContain("PROSSIMO CONTROLLO");
});

test("Telegram conserva le pagine di una notifica parzialmente inviata con il vecchio piè di pagina", async () => {
  const { producer } = await import("../src/version");
  const old = "TradingSim · build con commit sconosciuto";
  const text = "a".repeat(3900 - old.length - 1);
  const sent: string[] = [];
  const channel = new TelegramChannel("0:fake", "42", (async (_url, init) => {
    sent.push(JSON.parse(String(init?.body)).text);
    return Response.json({ ok: true });
  }) as typeof fetch);
  const message = { id:"parziale", kind:"resoconto" as const, text, producer:{...producer, commit:null}, partsSent:1 };
  const checkpoints: number[] = [];
  await channel.send(message, async part => { checkpoints.push(part); });
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("(2/2)");
  expect(sent[0]).toEndWith("Versione " + producer.version + " · revisione non registrata");
  expect(checkpoints).toEqual([2]);

  const prior = "abcdef0123456789abcdef0123456789abcdef01";
  const ambiguous = "b".repeat(3900 - ("TradingSim · commit " + prior.slice(0,7)).length - 2);
  await expect(channel.send({...message, text: ambiguous, producer:{...producer, commit:prior}}, async () => {}))
    .rejects.toThrow("Impaginazione Telegram precedente non verificabile");
  expect(sent).toHaveLength(1);
});
