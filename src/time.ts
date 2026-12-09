export const slots = ["09:00", "15:40", "18:30", "21:40"] as const;
export const scheduledSlots = ["09:00", "12:30", "15:40", "18:30", "21:40"] as const;
export type Slot = typeof slots[number];
export type Wake = { date: string; slot: Slot; id: string };
const format = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function rome(now: Date) {
  const p = Object.fromEntries(format.formatToParts(now).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

export function wake(date: string, slot: Slot): Wake {
  return { date, slot, id: `${date}-${slot.replace(":", "")}` };
}

export function missed(after: Wake, before: Wake) {
  const result: string[] = [];
  const day = new Date(after.date + "T00:00:00Z");
  for (; day.toISOString().slice(0, 10) <= before.date; day.setUTCDate(day.getUTCDate() + 1)) {
    for (const slot of slots) {
      const entry = wake(day.toISOString().slice(0, 10), slot);
      if (entry.id > after.id && entry.id < before.id) result.push(`${entry.date} ${slot}`);
    }
  }
  return result;
}

// Keep logical slot IDs stable for the baton, order deduplication and health.
type SessionTimes = { date: string; open: string; close: string };
export function wakeTimes(now: Date, session?: SessionTimes | null) {
  const times = scheduledSlots.map(slot => ({ slot, time: slot as string }));
  if (!session || session.date !== newYork(now).date) return times;
  const open = +nyInstant(session.date, session.open), close = +nyInstant(session.date, session.close);
  const quarter = 15 * 60_000, buffer = 2 * 60_000;
  const first = open + 2 * quarter + buffer;
  const last = open + Math.floor((close - open - 2 * quarter) / quarter) * quarter + buffer;
  if (!Number.isFinite(first) || !Number.isFinite(last)) return times;
  const morning = rome(new Date(first)).time;
  const evening = rome(new Date(last)).time;
  if (Number.isFinite(first) && first < close - quarter && morning > "12:30" && morning < "18:30")
    times.find(x => x.slot === "15:40")!.time = morning;
  // Do not move the last check before or next to the retained middle check on a short session.
  if (Number.isFinite(last) && last > first && last < close - quarter && evening >= "18:45" && evening <= "21:40")
    times.find(x => x.slot === "21:40")!.time = evening;
  return times;
}

export function nextWake(now: Date, session?: SessionTimes | null) {
  const { date, time } = rome(now);
  const next = wakeTimes(now, session).find(slot => slot.time > time);
  if (next) return `${date} ${next.time}`;
  return `${dateOffset(date, 1)} 09:00`;
}

const nyFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function newYork(at: Date) {
  const p = Object.fromEntries(nyFormat.formatToParts(at).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

export function nyInstant(date: string, time: string) {
  const requested = Date.parse(`${date}T${time}:00Z`);
  const guess = newYork(new Date(requested));
  return new Date(requested + requested - Date.parse(`${guess.date}T${guess.time}:00Z`));
}

export function dateOffset(date: string, days: number) {
  const day = new Date(date + "T00:00:00Z");
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

export const validDate = (value: unknown): value is string => typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
