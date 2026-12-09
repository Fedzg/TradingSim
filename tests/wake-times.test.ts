import { expect, test } from "bun:test";
import { nextWake, wakeTimes } from "../src/time";

const schedule = (date: string, close = "16:00") => ({ date, open: "09:30", close });
const at = (date: string) => new Date(date + "T14:30:00Z");
const times = (date: string, close?: string) => wakeTimes(at(date), schedule(date, close)).map(x => x.time);

test("Paper entry checks line up with two fresh closed candles, keeping slot IDs", () => {
  const day = "2026-12-09";
  expect(times(day)).toEqual(["09:00", "12:30", "16:02", "18:30", "21:32"]);
  expect(wakeTimes(at(day), schedule(day)).map(x => x.slot)).toEqual(["09:00", "12:30", "15:40", "18:30", "21:40"]);
  expect(nextWake(new Date(day + "T14:40:00Z"), schedule(day))).toBe(day + " 16:02");
  expect(nextWake(new Date(day + "T20:32:00Z"), schedule(day))).toBe("2026-12-10 09:00");
});

test("US and EU DST diverge without changing the New York candle times", () => {
  expect(times("2026-11-02")).toEqual(["09:00", "12:30", "16:02", "18:30", "21:32"]);
  expect(times("2026-10-28")).toEqual(["09:00", "12:30", "15:02", "18:30", "20:32"]);
});

test("Early close keeps the late report rather than duplicating the middle check", () => {
  expect(times("2026-11-27", "13:00")).toEqual(["09:00", "12:30", "16:02", "18:30", "21:40"]);
});

test("Missing or previous-day calendar retains legacy wake times and entry safeguards", () => {
  const day = "2026-12-09";
  expect(wakeTimes(at(day), schedule("2026-12-08"))).toEqual(wakeTimes(at(day)));
  expect(wakeTimes(at(day), null).map(x => x.time)).toEqual(["09:00", "12:30", "15:40", "18:30", "21:40"]);
});
