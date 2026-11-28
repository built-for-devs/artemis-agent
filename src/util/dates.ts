// Calendar helpers in the config's timezone.
import { localParts } from "../triggers/schedule.ts";

function iso(y: number, m: number, d: number): string {
  return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
}

/** Today's date (YYYY-MM-DD) in a timezone. */
export function localDate(now: Date, timeZone: string): string {
  const p = localParts(now, timeZone);
  return iso(p.year, p.month, p.day);
}

/** The last full Monday-to-Sunday week before `now`, in a timezone. */
export function lastFullWeek(now: Date, timeZone: string): { weekStart: string; weekEnd: string } {
  const p = localParts(now, timeZone);
  const sinceMonday = (p.weekday + 6) % 7;
  const thisMonday = Date.UTC(p.year, p.month - 1, p.day - sinceMonday);
  const start = new Date(thisMonday - 7 * 86_400_000);
  const end = new Date(thisMonday - 86_400_000);
  return { weekStart: start.toISOString().slice(0, 10), weekEnd: end.toISOString().slice(0, 10) };
}
