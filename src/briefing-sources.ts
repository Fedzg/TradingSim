import { issuers } from "./edgar";
import type { News } from "./market";

const cme = "https://www.cmegroup.com/markets/";
const calendars = [
  ["GC", cme + "metals/precious/gold.calendar.html"],
  ["MGC", cme + "metals/precious/e-micro-gold/calendar"],
  ["CL", cme + "energy/crude-oil/light-sweet-crude.calendar.html"],
  ["MCL", cme + "energy/crude-oil/micro-wti-crude-oil.calendar.html"],
  ["BZ", cme + "energy/crude-oil/brent-crude-oil-last-day.calendar.html"],
] as const;

export function officialBriefingSources(news: News | undefined, now: Date): string[] {
  const age = +now - Date.parse(news?.lastSuccess ?? "");
  const fresh = !!news && !news.error && age >= 0 && age <= 30 * 60_000;
  const mode = fresh ? news?.edgar : undefined;
  const filings = (mode === "ok" || mode === "partial" ? news?.articles ?? [] : []).flatMap(article => {
    if (article.source !== "SEC EDGAR" || !article.title || !URL.canParse(article.link)) return [];
    const title = /^(AAPL|MSFT|NVDA) · SEC (8-K|10-Q|10-K) · (risultati|management|operazione societaria|comunicazione regolamentare)$/.exec(article.title);
    if (!title) return [];
    const symbol = title[1] as keyof typeof issuers;
    const url = new URL(article.link);
    const path = new RegExp("^/Archives/edgar/data/" + Number(issuers[symbol]) + "/[0-9]{18}/[-a-zA-Z0-9_.]+[.]html?$");
    const at = Date.parse(article.published);
    if (url.origin !== "https://www.sec.gov" || url.username || url.password || url.search || url.hash ||
        !path.test(url.pathname) || !Number.isFinite(at) || at > +now || +now - at > 48 * 3600_000) return [];
    return [{ title: article.title, link: url.href, at }];
  }).sort((a,b) => b.at - a.at);
  const recent = [...new Map(filings.map(row => [row.link,row])).values()].sort((a,b) => b.at - a.at).slice(0, 2);
  const sec = recent.length
    ? recent.flatMap(row => [`• ${row.title} · depositato ${new Date(row.at).toISOString()}. Data dell’evento non verificata.`,row.link])
    : [mode === "ok" ? "SEC EDGAR: nessun deposito recente fra quelli monitorati." :
      mode === "partial" ? "SEC EDGAR: verifica parziale, nessun deposito recente confermato." :
      "SEC EDGAR: nessuna verifica automatica in questo briefing."];
  return [
    "FONTI UFFICIALI",
    ...sec, "Archivio depositi SEC", "https://www.sec.gov/search-filings",
    "CME: calendari delle scadenze. Il link non conferma il contratto attivo.",
    ...calendars.flatMap(([symbol,url]) => [symbol,url]),
    "FRED: serie giornaliera del Treasury USA 10Y", "https://fred.stlouisfed.org/series/DGS10",
  ];
}
