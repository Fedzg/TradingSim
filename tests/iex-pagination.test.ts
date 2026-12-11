import { expect, test } from "bun:test";
import { Market } from "../src/market";
import type { Mcp } from "../src/mcp";

const now = new Date("2026-12-11T15:02:09Z");
const base = Date.parse("2026-12-11T14:30:00Z");
const bar = (i: number) => ({ t: new Date(base + i * 900000).toISOString(), o: 100, h: 101, l: 99, c: 100, v: 50 });
type Query = { timeframe: string; page_token?: string; start: string; symbols: string; feed: string; limit: number };
const extras = async ({ symbol }: { symbol: string }) => ({ symbol, source: "fixture", updated: null, intervals: {} });
function fixture(fn: (args: Query) => unknown) {
  const calls: Query[] = [];
  const mcp: Mcp = { async call(tool, args) {
    expect(tool).toBe("get_stock_bars");
    const query = args as Query;
    calls.push(query);
    return { structuredContent: fn(query) };
  } };
  return { calls, charts: () => new Market(mcp, false, undefined, extras).charts(now) };
}

test("recovers late-page symbols and appends the remaining bars of a split symbol", async () => {
  const f = fixture(q => {
    if (q.timeframe === "1Day") return { bars: {}, next_page_token: null };
    if (!q.page_token) return { bars: { QQQ: [bar(0), bar(1)], SPY: [bar(-1)] }, next_page_token: "more" };
    expect(q.page_token).toBe("more");
    return { bars: { SPY: [bar(0), bar(1)], TLT: [bar(0), bar(1)] }, next_page_token: null };
  });
  const result = await f.charts();
  const intra = f.calls.filter(q => q.timeframe === "15Min");
  expect(intra).toHaveLength(2);
  expect(intra[1]).toEqual({ ...intra[0], page_token: "more" });
  expect(intra[0].feed).toBe("iex");
  expect(result.find(s => s.symbol === "SPY")!.intervals["15Min"].map(b => b.t)).toEqual([-1, 0, 1].map(i => bar(i).t));
  expect(result.find(s => s.symbol === "TLT")!.intervals["15Min"].map(b => b.t)).toEqual([bar(0).t, bar(1).t]);
  expect(result.find(s => s.symbol === "IWM")!.intervalErrors).toEqual({});
});

test("also paginates daily bars and retains only the last 48 in provider order", async () => {
  const f = fixture(q => q.timeframe === "15Min" ? { bars: null } : q.page_token
    ? { bars: { SPY: [bar(50)] }, next_page_token: null }
    : { bars: { SPY: Array.from({ length: 50 }, (_, i) => bar(i)) }, next_page_token: "daily" });
  const spy = (await f.charts()).find(s => s.symbol === "SPY")!;
  expect(spy.intervals["1Day"].map(b => b.t)).toEqual(Array.from({ length: 48 }, (_, i) => bar(i + 3).t));
  expect(f.calls.filter(q => q.timeframe === "15Min")).toHaveLength(1);
});

for (const mode of ["repeat", "limit", "malformed"] as const) {
  test("fails closed on incomplete pagination: " + mode, async () => {
    let count = 0;
    const f = fixture(q => q.timeframe === "1Day" ? { bars: { SPY: [bar(-100)] } }
      : { bars: { SPY: [bar(count++)] }, next_page_token: mode === "limit" ? "p" + count
        : mode === "malformed" && count > 1 ? 17 : "repeat" });
    const spy = (await f.charts()).find(s => s.symbol === "SPY")!;
    expect(spy.intervals["15Min"]).toEqual([]);
    expect(spy.intervalErrors?.["15Min"]).toBeDefined();
    expect(spy.intervals["1Day"]).toHaveLength(1);
    expect(count).toBe(mode === "limit" ? 8 : 2);
  });
}
