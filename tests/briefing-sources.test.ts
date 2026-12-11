import { test, expect } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { State } from "../src/state";
import { buildGoldReport } from "../src/gold-briefing";
import { officialBriefingSources } from "../src/briefing-sources";
import type { Article, News } from "../src/market";

const now = new Date("2026-12-11T11:30:00Z");
const doc: Article = { title:"AAPL · SEC 8-K · risultati", source:"SEC EDGAR",
  published:"2026-12-11T11:15:00Z", summary:"fixture", symbols:["AAPL"],
  link:"https://www.sec.gov/Archives/edgar/data/320193/000032019326000001/doc.htm" };
const snapshot: News = {checked:now.toISOString(),lastSuccess:now.toISOString(),edgar:"ok",articles:[doc]};
test("briefing: only fresh, deduplicated SEC filings with the matching issuer and canonical URL", () => {
  const rows = officialBriefingSources({...snapshot, articles:[
    doc, doc,
    {...doc, link: doc.link.replace("320193/", "789019/")},
    {...doc, link: doc.link.replace("www.sec.gov", "bad.example")},
    {...doc, link: doc.link.replace("doc.htm", "other.htm"), published:"2026-12-11T11:31:00Z"},
  ]}, now);
  expect(rows.filter(x=>x.startsWith("• AAPL"))).toHaveLength(1);
  expect(rows).toContain(doc.link);
  expect(rows.join("\n")).not.toContain("bad.example");
  expect(rows.join("\n")).not.toContain("789019");
  expect(officialBriefingSources({...snapshot,lastSuccess:"2026-12-11T10:00:00Z"}, now)).not.toContain(doc.link);
  expect(officialBriefingSources({...snapshot,edgar:"disabled"}, now)).not.toContain(doc.link);
  expect(officialBriefingSources({...snapshot,edgar:"partial",articles:[]}, now).join("\n")).toContain("verifica parziale");
});
test("briefing: spot timestamp age, observation day, and official links are separate from market claims", async () => {
  const root = await mkdtemp(join(tmpdir(),"tradingsim-official-sources-"));
  try {
    const s = new State(root);
    await s.write("news.json",snapshot);
    await s.write("fake-gold-quotes.json",[
      {symbol:"XAUUSD=X",provider:"Twelve Data · quote 1min",regularMarketPrice:2400,regularMarketTime:+now/1000-120,currency:"USD"},
      {symbol:"^TNX",provider:"FRED",observationDate:"2026-12-09",regularMarketPrice:4.15,regularMarketTime:+now/1000-86400},
      {symbol:"DX-Y.NYB",regularMarketPrice:105,regularMarketTime:+now/1000-120,currency:"USD"},
    ]);
    const result = await buildGoldReport(s,now,true);
    expect(result.text).toContain("età del timestamp 2 min");
    expect(result.text).toContain("latenza non verificabile");
    expect(result.text).toContain("osservazione giornaliera FRED del 2026-12-09. Ora di pubblicazione non verificata.");
    expect(result.text).toMatch(/105,00 punti/);
    expect(result.text).toContain("Il link non conferma il contratto attivo");
    expect(result.text).toContain(doc.link);
    expect(result.text).toContain("Nessun ordine inviato: briefing informativo.");
  } finally { await rm(root,{recursive:true,force:true}); }
});
