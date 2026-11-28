// Schedule strings in job files: "weekly 1 09:45", "daily 07:30", "every 30m", "every 2h".
// Weekday 0 or 7 is Sunday, 1 is Monday. Times are in the config's timezone.
import { ConfigError } from "../errors.ts";

export type Schedule =
  | { kind: "weekly"; weekday: number; hour: number; minute: number; source: string }
  | { kind: "daily"; hour: number; minute: number; source: string }
  | { kind: "interval"; minutes: number; source: string };

export function parseSchedule(source: string): Schedule {
  const s = source.trim().toLowerCase().replace(/\s+/g, " ");
  let m = /^weekly ([0-7]) (\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const { hour, minute } = clock(m[2]!, m[3]!, source);
    return { kind: "weekly", weekday: Number(m[1]) % 7, hour, minute, source };
  }
  m = /^daily (\d{1,2}):(\d{2})$/.exec(s);
  if (m) {
    const { hour, minute } = clock(m[1]!, m[2]!, source);
    return { kind: "daily", hour, minute, source };
  }
  m = /^every (\d+)(m|h)$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    const minutes = m[2] === "h" ? n * 60 : n;
    const valid = minutes >= 1 && (minutes < 60 ? 60 % minutes === 0 : minutes % 60 === 0 && 24 % (minutes / 60) === 0);
    if (!valid) {
      throw new ConfigError(`schedule "${source}": interval must divide an hour (1-30m, 60m) or a day (1h, 2h, 3h, 4h, 6h, 8h, 12h, 24h)`);
    }
    return { kind: "interval", minutes, source };
  }
  throw new ConfigError(`schedule "${source}" is not one of "weekly <0-7> HH:MM", "daily HH:MM", "every <n>m", "every <n>h"`);
}

function clock(h: string, mm: string, source: string): { hour: number; minute: number } {
  const hour = Number(h);
  const minute = Number(mm);
  if (hour > 23 || minute > 59) throw new ConfigError(`schedule "${source}": time out of range`);
  return { hour, minute };
}

/** Five-field cron in the schedule's own timezone. */
export function toCron(schedule: Schedule): string {
  switch (schedule.kind) {
    case "weekly":
      return `${schedule.minute} ${schedule.hour} * * ${schedule.weekday}`;
    case "daily":
      return `${schedule.minute} ${schedule.hour} * * *`;
    case "interval":
      if (schedule.minutes < 60) return `*/${schedule.minutes} * * * *`;
      if (schedule.minutes === 60) return "0 * * * *";
      if (schedule.minutes === 1440) return "0 0 * * *";
      return `0 */${schedule.minutes / 60} * * *`;
  }
}

/** Offset of a timezone from UTC, in minutes, at a given instant (Dublin in summer: +60). */
export function zoneOffsetMinutes(timeZone: string, at: Date): number {
  const parts = localParts(at, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  return Math.round((asUtc - Math.floor(at.getTime() / 60000) * 60000) / 60000);
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

export function localParts(at: Date, timeZone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  });
  const get = (type: string): string => fmt.formatToParts(at).find((p) => p.type === type)?.value ?? "0";
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    weekday: weekdays.indexOf(get("weekday")),
  };
}

/**
 * Moves a schedule from one timezone to another using the offsets in force at `at`.
 * Host schedulers that only speak UTC (Vercel, Netlify) get the result; re-run
 * `artemis schedule install` when daylight saving changes the offset.
 */
export function shiftSchedule(schedule: Schedule, fromTz: string, toTz: string, at: Date): Schedule {
  if (schedule.kind === "interval") return schedule;
  const delta = zoneOffsetMinutes(toTz, at) - zoneOffsetMinutes(fromTz, at);
  let total = schedule.hour * 60 + schedule.minute + delta;
  let dayShift = 0;
  while (total < 0) {
    total += 1440;
    dayShift -= 1;
  }
  while (total >= 1440) {
    total -= 1440;
    dayShift += 1;
  }
  const hour = Math.floor(total / 60);
  const minute = total % 60;
  if (schedule.kind === "daily") return { ...schedule, hour, minute };
  return { ...schedule, hour, minute, weekday: (((schedule.weekday + dayShift) % 7) + 7) % 7 };
}

/** True when the schedule fires in the minute containing `at`, judged in `timeZone`. */
export function isDue(schedule: Schedule, at: Date, timeZone: string): boolean {
  const p = localParts(at, timeZone);
  switch (schedule.kind) {
    case "weekly":
      return p.weekday === schedule.weekday && p.hour === schedule.hour && p.minute === schedule.minute;
    case "daily":
      return p.hour === schedule.hour && p.minute === schedule.minute;
    case "interval":
      return (p.hour * 60 + p.minute) % schedule.minutes === 0;
  }
}

/** True when a schedule fires more than once a day, which Vercel Hobby rejects. */
export function isSubDaily(schedule: Schedule): boolean {
  return schedule.kind === "interval" && schedule.minutes < 1440;
}
