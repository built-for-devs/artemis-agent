import { describe, expect, it } from "vitest";
import { isDue, isSubDaily, localParts, parseSchedule, shiftSchedule, toCron, zoneOffsetMinutes } from "../src/triggers/schedule.ts";
import { lastFullWeek, localDate } from "../src/util/dates.ts";

describe("schedule parsing", () => {
  it("parses the three spec formats to cron", () => {
    expect(toCron(parseSchedule("weekly 1 09:45"))).toBe("45 9 * * 1");
    expect(toCron(parseSchedule("daily 07:30"))).toBe("30 7 * * *");
    expect(toCron(parseSchedule("every 30m"))).toBe("*/30 * * * *");
    expect(toCron(parseSchedule("every 2h"))).toBe("0 */2 * * *");
    expect(toCron(parseSchedule("every 60m"))).toBe("0 * * * *");
    expect(toCron(parseSchedule("every 24h"))).toBe("0 0 * * *");
    expect(toCron(parseSchedule("  Weekly 7 18:00 "))).toBe("0 18 * * 0");
  });

  it("rejects malformed schedules", () => {
    for (const bad of ["weekly 8 09:00", "daily 25:00", "daily 7:61", "every 7m", "every 5h", "hourly", "every 0m"]) {
      expect(() => parseSchedule(bad), bad).toThrow();
    }
  });

  it("knows sub-daily schedules", () => {
    expect(isSubDaily(parseSchedule("every 30m"))).toBe(true);
    expect(isSubDaily(parseSchedule("daily 07:30"))).toBe(false);
  });

  it("computes zone offsets across daylight saving", () => {
    expect(zoneOffsetMinutes("Europe/Dublin", new Date("2026-07-01T12:00:00Z"))).toBe(60);
    expect(zoneOffsetMinutes("Europe/Dublin", new Date("2026-12-01T12:00:00Z"))).toBe(0);
    expect(zoneOffsetMinutes("America/Los_Angeles", new Date("2026-12-01T12:00:00Z"))).toBe(-480);
  });

  it("shifts schedules between zones, crossing day boundaries", () => {
    const summer = new Date("2026-07-01T12:00:00Z");
    expect(toCron(shiftSchedule(parseSchedule("weekly 1 09:45"), "Europe/Dublin", "UTC", summer))).toBe("45 8 * * 1");
    expect(toCron(shiftSchedule(parseSchedule("weekly 1 00:30"), "Europe/Dublin", "UTC", summer))).toBe("30 23 * * 0");
    expect(toCron(shiftSchedule(parseSchedule("weekly 6 23:30"), "UTC", "Europe/Dublin", summer))).toBe("30 0 * * 0");
    expect(toCron(shiftSchedule(parseSchedule("daily 07:30"), "Europe/Dublin", "UTC", summer))).toBe("30 6 * * *");
    expect(shiftSchedule(parseSchedule("every 30m"), "Europe/Dublin", "UTC", summer).kind).toBe("interval");
  });

  it("decides due minutes in the config timezone", () => {
    const tz = "Europe/Dublin";
    const monday = new Date("2026-11-30T09:45:20Z");
    expect(isDue(parseSchedule("weekly 1 09:45"), monday, tz)).toBe(true);
    expect(isDue(parseSchedule("weekly 2 09:45"), monday, tz)).toBe(false);
    expect(isDue(parseSchedule("daily 09:45"), monday, tz)).toBe(true);
    expect(isDue(parseSchedule("every 15m"), monday, tz)).toBe(true);
    expect(isDue(parseSchedule("every 30m"), monday, tz)).toBe(false);
    expect(localParts(monday, tz).weekday).toBe(1);
  });

  it("finds the last full week and local date", () => {
    expect(lastFullWeek(new Date("2026-11-27T10:00:00Z"), "Europe/Dublin")).toEqual({ weekStart: "2026-11-16", weekEnd: "2026-11-22" });
    expect(lastFullWeek(new Date("2026-11-30T09:45:00Z"), "Europe/Dublin")).toEqual({ weekStart: "2026-11-23", weekEnd: "2026-11-29" });
    expect(localDate(new Date("2026-11-27T23:30:00Z"), "Asia/Tokyo")).toBe("2026-11-28");
  });
});
