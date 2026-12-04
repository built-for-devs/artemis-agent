import { describe, expect, it } from "vitest";
import { buildPlan, installSchedule } from "../src/hosts/index.ts";
import { cronLines, cronPlan, launchdPlan, mergeCrontab, readCrontab, CRON_BEGIN, CRON_END, type LocalEnv } from "../src/hosts/local/install.ts";
import { mergeToml, netlifyPlan } from "../src/hosts/netlify/install.ts";
import { applyPlan, describePlan, scheduledEntries } from "../src/hosts/plan.ts";
import { dueEntries, SerialQueue } from "../src/hosts/railway/scheduler.ts";
import { cronAuthorized } from "../src/hosts/vercel/handler.ts";
import { vercelPlan } from "../src/hosts/vercel/install.ts";
import { defineJob } from "../src/job.ts";
import { loadJobs } from "../src/jobs.ts";
import { makeConfig } from "./helpers.ts";

const summer = new Date("2026-07-01T12:00:00Z");
const jobs = [
  defineJob({ name: "weekly-report", skill: "weekly-report", schedule: "weekly 1 09:45", tools: ["quiver.read"], timeoutSec: 600, hosted: true }),
  defineJob({ name: "ai-visibility", skill: "ai-visibility", schedule: "weekly 2 06:00", tools: ["quiver.read"], timeoutSec: 1800, hosted: false }),
  defineJob({ name: "poller", skill: "change-pipeline", schedule: "every 30m", webhook: "deploy", tools: ["quiver.read"], timeoutSec: 600, hosted: true }),
  defineJob({ name: "hook-only", skill: "change-pipeline", webhook: "deploy", tools: ["quiver.read"], timeoutSec: 600, hosted: true }),
];
const env: LocalEnv = { home: "/Users/op", cwd: "/srv/artemis", uid: 501, shell: "/bin/zsh", machineTz: "UTC", now: summer };

describe("local host install safety", () => {
  const cfg = makeConfig({ logs: { dir: "runs" } });

  it("creates runs/ and runs/launchd/ before installing, and points cron output at a log under runs/", () => {
    expect(launchdPlan(cfg, jobs, env, false).mkdirs).toEqual(["/srv/artemis/runs", "/srv/artemis/runs/launchd"]);
    expect(launchdPlan(cfg, jobs, env, true).mkdirs).toEqual([]);
    const cron = cronPlan(cfg, jobs, { ...env, currentCrontab: "" }, false);
    expect(cron.mkdirs).toEqual(["/srv/artemis/runs"]);
    expect(cron.commands[0]!.input).toContain(">> '/srv/artemis/runs/cron.log' 2>&1");
    const log: string[] = [];
    applyPlan(cron, { mkdir: (p) => log.push(`mkdir ${p}`), write: () => undefined, remove: () => undefined, exec: (c) => log.push(`x ${c}`) });
    expect(log).toEqual(["mkdir /srv/artemis/runs", "x crontab"]);
    expect(describePlan(cron)).toMatch(/^mkdir \/srv\/artemis\/runs/);
  });

  it("treats only 'no crontab for user' as empty and aborts on any other crontab -l failure", () => {
    const fail = (stderr: string) => () => {
      throw Object.assign(new Error("Command failed: crontab -l"), { status: 1, stderr });
    };
    expect(readCrontab(() => "0 1 * * * backup\n")).toBe("0 1 * * * backup\n");
    expect(readCrontab(fail("no crontab for op\n"))).toBe("");
    expect(() => readCrontab(fail("crontab: cannot open /var/spool/cron: Permission denied"))).toThrow(/crontab -l failed.*nothing was written/);
    expect(() => buildPlan(cfg, jobs, { dryRun: false, uninstall: false, platform: "linux", local: env, crontabList: fail("permission denied") })).toThrow(/nothing was written/);
  });

  it("escapes % in crontab lines", () => {
    const lines = cronLines(cfg, jobs.slice(0, 1), { ...env, cwd: "/srv/50%off" });
    expect(lines.filter((l) => l.includes("50")).every((l) => l.includes("50\\%off") && !/[^\\]%/.test(l))).toBe(true);
  });
});

describe("local host", () => {
  it("writes one launchd plist per job plus carry-out, converted to the machine timezone", () => {
    const plan = launchdPlan(makeConfig(), jobs, env, false);
    expect(plan.writes.map((w) => w.path)).toEqual([
      "/Users/op/Library/LaunchAgents/dev.artemis.weekly-report.plist",
      "/Users/op/Library/LaunchAgents/dev.artemis.ai-visibility.plist",
      "/Users/op/Library/LaunchAgents/dev.artemis.poller.plist",
      "/Users/op/Library/LaunchAgents/dev.artemis.carryout.plist",
    ]);
    const weekly = plan.writes[0]!.content;
    expect(weekly).toContain("<key>Weekday</key>\n    <integer>1</integer>");
    expect(weekly).toContain("<key>Hour</key>\n    <integer>8</integer>");
    expect(weekly).toContain("exec node dist/src/cli.js &apos;run&apos; &apos;weekly-report&apos;".replace(/&apos;/g, "'"));
    expect(weekly).not.toMatch(/sk-|qk_/);
    expect(plan.writes[3]!.content).toContain("<key>StartInterval</key>\n  <integer>1800</integer>");
    expect(plan.commands.filter((c) => c.args[0] === "bootstrap")).toHaveLength(4);
    expect(plan.notes[0]).toContain("Europe/Dublin");
    const un = launchdPlan(makeConfig(), jobs, env, true);
    expect(un.writes).toHaveLength(0);
    expect(un.removes).toHaveLength(4);
  });

  it("manages a crontab block with CRON_TZ and keeps other lines", () => {
    const plan = cronPlan(makeConfig(), jobs, { ...env, currentCrontab: "0 1 * * * backup\n" }, false);
    const tab = plan.commands[0]!.input!;
    expect(tab.startsWith("0 1 * * * backup\n" + CRON_BEGIN)).toBe(true);
    expect(tab).toContain("CRON_TZ=Europe/Dublin");
    expect(tab).toContain("45 9 * * 1 /bin/zsh -lc");
    expect(tab).toContain("*/30 * * * *");
    expect(mergeCrontab(tab, null)).toBe("0 1 * * * backup\n");
    expect(mergeCrontab(`${CRON_BEGIN}\nx\n${CRON_END}\n`, ["a"])).toBe("a\n");
  });
});

describe("vercel host", () => {
  it("writes one Vercel Schedule per hosted job and carry-out, in the config timezone, keeping other entries", () => {
    const current = { crons: [{ path: "/api/other", schedule: "0 0 * * *" }], schedules: { mine: { schedule: "0 1 * * *", path: "/api/mine" } }, regions: ["dub1"] };
    const plan = vercelPlan(makeConfig(), jobs, { cwd: "/p", now: summer, uninstall: false, current: JSON.stringify(current) });
    const json = JSON.parse(plan.writes.find((w) => w.path === "/p/vercel.json")!.content);
    expect(json.crons).toEqual([{ path: "/api/other", schedule: "0 0 * * *" }]);
    expect(json.schedules).toEqual({
      mine: { schedule: "0 1 * * *", path: "/api/mine" },
      "artemis-weekly-report": { schedule: "45 9 * * 1", timezone: "Europe/Dublin", path: "/api/cron/weekly-report", requestMethod: "GET" },
      "artemis-poller": { schedule: "*/30 * * * *", timezone: "Europe/Dublin", path: "/api/cron/poller", requestMethod: "GET" },
      "artemis-carryout": { schedule: "*/30 * * * *", timezone: "Europe/Dublin", path: "/api/cron/carryout", requestMethod: "GET" },
    });
    expect(json.regions).toEqual(["dub1"]);
    expect(json.functions["api/**/*.js"].maxDuration).toBe(300);
    const notes = plan.notes.join("\n");
    expect(notes).toMatch(/ai-visibility has hosted: false/);
    expect(notes).not.toMatch(/daylight saving changes/);
    expect(notes).toMatch(/weekly-report may run 600 s, but Vercel Hobby stops functions at 300 s/);
    expect(plan.writes.map((w) => w.path)).toContain("/p/api/cron/[job].js");
  });

  it("on Hobby runs nothing more often than every 15 minutes", () => {
    const fast = [defineJob({ name: "fast", skill: "change-pipeline", schedule: "every 10m", tools: ["quiver.read"], timeoutSec: 300, hosted: true })];
    const plan = vercelPlan(makeConfig({ carryout: { everyMinutes: 11 } }), fast, { cwd: "/p", now: summer, uninstall: false });
    const json = JSON.parse(plan.writes.find((w) => w.path === "/p/vercel.json")!.content);
    expect(Object.keys(json.schedules)).toEqual(["artemis-carryout"]);
    expect(json.schedules["artemis-carryout"].schedule).toBe("*/15 * * * *");
    expect(json).not.toHaveProperty("crons");
    expect(plan.notes.join("\n")).toMatch(/fast runs every 10 minutes; Vercel Hobby runs a schedule at most every 15 minutes, so it is left out/);
    const pro = vercelPlan(makeConfig({ carryout: { everyMinutes: 11 }, vercel: { plan: "pro" } }), fast, { cwd: "/p", now: summer, uninstall: false });
    expect(Object.keys(JSON.parse(pro.writes.at(-1)!.content).schedules)).toEqual(["artemis-fast", "artemis-carryout"]);
  });

  it("converts crons an earlier install wrote, with no duplicates, and uninstalls only its own schedules", () => {
    const earlier = { crons: [{ path: "/api/cron/weekly-report", schedule: "45 8 * * 1" }, { path: "/api/cron/carryout", schedule: "*/30 * * * *" }, { path: "/api/other", schedule: "0 0 * * *" }] };
    const plan = vercelPlan(makeConfig({ vercel: { plan: "enterprise" } }), jobs, { cwd: "/p", now: summer, uninstall: false, current: JSON.stringify(earlier) });
    const json = JSON.parse(plan.writes.find((w) => w.path === "/p/vercel.json")!.content);
    expect(json.crons).toEqual([{ path: "/api/other", schedule: "0 0 * * *" }]);
    expect(Object.values(json.schedules).map((s) => (s as { path: string }).path)).toEqual(["/api/cron/weekly-report", "/api/cron/poller", "/api/cron/carryout"]);
    expect(json.functions["api/**/*.js"].maxDuration).toBe(800);
    expect(plan.notes.join("\n")).toMatch(/converted 2 crons an earlier install wrote .*your other crons are kept/);
    // Installing again changes nothing.
    const again = vercelPlan(makeConfig({ vercel: { plan: "enterprise" } }), jobs, { cwd: "/p", now: summer, uninstall: false, current: JSON.stringify(json) });
    expect(JSON.parse(again.writes.at(-1)!.content)).toEqual(json);
    const un = vercelPlan(makeConfig(), jobs, { cwd: "/p", now: summer, uninstall: true, current: JSON.stringify({ ...json, schedules: { ...json.schedules, mine: { schedule: "0 1 * * *", path: "/api/mine" } } }) });
    const after = JSON.parse(un.writes[0]!.content);
    expect(after.schedules).toEqual({ mine: { schedule: "0 1 * * *", path: "/api/mine" } });
    expect(after.crons).toEqual([{ path: "/api/other", schedule: "0 0 * * *" }]);
    expect(un.removes).toHaveLength(2);
    const bare = vercelPlan(makeConfig(), jobs, { cwd: "/p", now: summer, uninstall: true, current: JSON.stringify(json) });
    expect(JSON.parse(bare.writes[0]!.content)).not.toHaveProperty("schedules");
  });

  it("dry-run prints the schedules and writes nothing", () => {
    const out = installSchedule(makeConfig({ host: "vercel" }), jobs, { dryRun: true, uninstall: false, cwd: "/tmp/none", now: summer });
    expect(out).toContain('"artemis-weekly-report"');
    expect(out).toContain('"timezone": "Europe/Dublin"');
    expect(out).not.toContain('"crons"');
  });

  it("checks CRON_SECRET as a Bearer token", () => {
    expect(cronAuthorized("Bearer abc", "abc")).toBe(true);
    expect(cronAuthorized("Bearer abc", undefined)).toBe(false);
    expect(cronAuthorized("abc", "abc")).toBe(false);
    // A placeholder secret authorises nothing, even when the caller sends it.
    expect(cronAuthorized("Bearer undefined", "undefined")).toBe(false);
    expect(cronAuthorized("Bearer  ", " ")).toBe(false);
  });
});

describe("netlify host", () => {
  it("writes a scheduled function per hosted job, the background runner and the hook", () => {
    const plan = netlifyPlan(makeConfig(), jobs, { cwd: "/n", now: summer, uninstall: false, currentToml: '[build.environment]\n  NODE_VERSION = "22"\n' });
    const paths = plan.writes.map((w) => w.path);
    expect(paths).toEqual([
      "/n/netlify/functions/artemis-weekly-report.mjs",
      "/n/netlify/functions/artemis-poller.mjs",
      "/n/netlify/functions/artemis-carryout.mjs",
      "/n/netlify/functions/artemis-run-background.mjs",
      "/n/netlify/functions/artemis-deploy-hook.mjs",
      "/n/netlify.toml",
    ]);
    expect(plan.writes[0]!.content).toContain('export const config = { schedule: "45 8 * * 1" };');
    expect(plan.writes.at(-1)!.content).toContain('NODE_VERSION = "22"');
    expect(plan.writes.at(-1)!.content).toContain('directory = "netlify/functions"');
    expect(mergeToml(plan.writes.at(-1)!.content, null)).toBe('[build.environment]\n  NODE_VERSION = "22"\n');
    const un = netlifyPlan(makeConfig(), jobs, { cwd: "/n", now: summer, uninstall: true });
    expect(un.removes).toHaveLength(5);
  });
});

describe("railway host and install dispatch", () => {
  it("finds due entries and runs them serially without duplicates", async () => {
    const config = makeConfig();
    expect(dueEntries(config, jobs, new Date("2026-11-30T09:45:00Z")).map((e) => e.name)).toEqual(["weekly-report"]);
    expect(dueEntries(config, jobs, new Date("2026-11-30T10:00:00Z")).map((e) => e.name)).toEqual(["poller", "carryout"]);
    const q = new SerialQueue();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    expect(q.push("a", async () => { await gate; order.push("a"); }, () => undefined)).toBe(true);
    expect(q.push("a", async () => order.push("a2"), () => undefined)).toBe(false);
    expect(q.push("b", async () => { throw new Error("x"); }, (e) => order.push(`err:${(e as Error).message}`))).toBe(true);
    release();
    await q.idle();
    expect(order).toEqual(["a", "err:x"]);
  });

  it("dispatches by host and prints the plan on dry run", () => {
    const local = buildPlan(makeConfig(), jobs, { dryRun: true, uninstall: false, platform: "linux", local: { ...env, currentCrontab: "" } });
    expect(local.commands[0]!.cmd).toBe("crontab");
    const railway = installSchedule(makeConfig({ host: "railway" }), jobs, { dryRun: true, uninstall: false });
    expect(railway).toContain("Nothing is written");
    const dry = installSchedule(makeConfig({ host: "netlify" }), jobs, { dryRun: true, uninstall: false, cwd: "/tmp/none", now: summer });
    expect(dry).toContain("write /tmp/none/netlify.toml");
    expect(buildPlan(makeConfig({ host: "vercel" }), jobs, { dryRun: true, uninstall: false, cwd: "/tmp/none", now: summer }).writes.length).toBe(3);
    expect(buildPlan(makeConfig(), jobs, { dryRun: true, uninstall: false, platform: "darwin", local: env }).writes.length).toBe(4);
  });

  it("applies a plan through the IO layer", () => {
    const log: string[] = [];
    const io = {
      mkdir: (p: string) => log.push(`d ${p}`),
      write: (p: string) => log.push(`w ${p}`),
      remove: (p: string) => log.push(`r ${p}`),
      exec: (c: string, a: string[]) => {
        if (a[0] === "bootout") throw new Error("not loaded");
        log.push(`x ${c} ${a[0]}`);
      },
    };
    const report = applyPlan(launchdPlan(makeConfig(), jobs.slice(0, 1), env, false), io);
    expect(log.filter((l) => !l.startsWith("d "))).toEqual(["w /Users/op/Library/LaunchAgents/dev.artemis.weekly-report.plist", "w /Users/op/Library/LaunchAgents/dev.artemis.carryout.plist", "x launchctl bootstrap", "x launchctl bootstrap"]);
    expect(report.some((l) => l.startsWith("skipped launchctl bootout"))).toBe(true);
    expect(describePlan({ mkdirs: [], writes: [], removes: ["/a"], commands: [{ cmd: "crontab", args: ["-"], input: "x\n" }], notes: ["n"] })).toBe("remove /a\nrun crontab -\nx\nnote: n");
    expect(() => applyPlan({ mkdirs: [], writes: [], removes: [], commands: [{ cmd: "boom", args: [] }], notes: [] }, { ...io, exec: () => { throw new Error("fail"); } })).toThrow("fail");
  });

  it("the shipped jobs cover every scheduled skill the catalog implies", async () => {
    const shipped = await loadJobs();
    expect([...shipped.keys()].sort()).toEqual([
      "agent-readiness",
      "ai-visibility",
      "change-pipeline",
      "competitor-watch",
      "content-performance",
      "context-health",
      "daily-review",
      "listening",
      "os-health",
      "product-sync",
      "social-pipeline",
      "weekly-report",
    ]);
    expect(shipped.get("change-pipeline")!.webhook).toBe("deploy");
    expect(scheduledEntries(makeConfig(), shipped.values()).length).toBe(13);
  });

  it("rejects invalid job files", () => {
    expect(() => defineJob({ name: "Bad Name", skill: "x", schedule: "daily 07:00", tools: ["quiver.read"], timeoutSec: 60, hosted: true })).toThrow(/kebab-case/);
    expect(() => defineJob({ name: "x", skill: "x", schedule: "sometimes", tools: ["quiver.read"], timeoutSec: 60, hosted: true })).toThrow(/schedule/);
    expect(() => defineJob({ name: "x", skill: "x", tools: ["quiver.read"], timeoutSec: 60, hosted: true })).toThrow(/schedule or a webhook/);
    expect(() => defineJob({ name: "x", skill: "x", schedule: "daily 07:00", tools: ["read"], timeoutSec: 60, hosted: true })).toThrow(/scope.action/);
  });
});

describe("vercel host review fixes", () => {
  const jobsOf = (schedule: string) => [defineJob({ name: "j", skill: "s", schedule, tools: ["quiver.read"], timeoutSec: 300, hosted: true })];
  const scheduleOf = (plan: ReturnType<typeof vercelPlan>, name: string) => JSON.parse(plan.writes.at(-1)!.content).schedules[name]?.schedule;

  it("writes only valid crons for carry-out intervals that don't divide an hour or a day", () => {
    for (const [everyMinutes, plan, want] of [[90, "hobby", "0 */2 * * *"], [50, "hobby", "*/60 * * * *"], [50, "pro", "*/60 * * * *"], [11, "pro", "*/12 * * * *"], [11, "hobby", "*/15 * * * *"], [1000, "pro", "0 0 * * *"]] as const) {
      const p = vercelPlan(makeConfig({ carryout: { everyMinutes }, vercel: { plan } }), [], { cwd: "/p", now: summer, uninstall: false });
      const cron = scheduleOf(p, "artemis-carryout");
      expect([want, want.replace("*/60 * * * *", "0 * * * *")]).toContain(cron);
      expect(cron).toMatch(/^[\d*/ ]+$/);
    }
  });

  it("keeps schedules it doesn't own, even when they target /api/cron/, and refuses a name clash", () => {
    const current = { schedules: { "nightly-backup": { schedule: "0 2 * * *", path: "/api/cron/backup" } } };
    const plan = vercelPlan(makeConfig(), jobsOf("daily 07:00"), { cwd: "/p", now: summer, uninstall: false, current: JSON.stringify(current) });
    const json = JSON.parse(plan.writes.at(-1)!.content);
    expect(json.schedules["nightly-backup"]).toEqual(current.schedules["nightly-backup"]);
    const un = vercelPlan(makeConfig(), jobsOf("daily 07:00"), { cwd: "/p", now: summer, uninstall: true, current: JSON.stringify(json) });
    expect(JSON.parse(un.writes[0]!.content).schedules).toEqual(current.schedules);
    const clash = { schedules: { "artemis-j": { schedule: "0 2 * * *", path: "/api/other" } } };
    expect(() => vercelPlan(makeConfig(), jobsOf("daily 07:00"), { cwd: "/p", now: summer, uninstall: false, current: JSON.stringify(clash) })).toThrow(/artemis-j.*Nothing was written/);
  });
});

describe("vercel host: legacy cron ownership", () => {
  const jobs = [defineJob({ name: "j", skill: "s", schedule: "daily 07:00", tools: ["quiver.read"], timeoutSec: 300, hosted: true })];
  const foreign = [{ path: "/api/cron/cleanup", schedule: "0 3 * * *" }, { path: "/api/cron/my-sync?x=1", schedule: "0 4 * * *" }, { path: "/api/cron/j?x=1", schedule: "0 5 * * *" }];
  const ours = [{ path: "/api/cron/j", schedule: "0 7 * * *" }, { path: "/api/cron/carryout", schedule: "0 0 * * *" }];

  it("converts only crons for carry-out or a known job, and keeps every other /api/cron/ entry on install and uninstall", () => {
    const current = JSON.stringify({ crons: [...foreign, ...ours] });
    const plan = vercelPlan(makeConfig(), jobs, { cwd: "/p", now: summer, uninstall: false, current });
    const json = JSON.parse(plan.writes.at(-1)!.content);
    expect(json.crons).toEqual(foreign);
    expect(plan.notes.join("\n")).toMatch(/converted 2 crons an earlier install wrote \(\/api\/cron\/j, \/api\/cron\/carryout\)/);
    const un = vercelPlan(makeConfig(), jobs, { cwd: "/p", now: summer, uninstall: true, current });
    expect(JSON.parse(un.writes[0]!.content).crons).toEqual(foreign);
    const keepOnly = vercelPlan(makeConfig(), jobs, { cwd: "/p", now: summer, uninstall: false, current: JSON.stringify({ crons: foreign }) });
    expect(JSON.parse(keepOnly.writes.at(-1)!.content).crons).toEqual(foreign);
    expect(keepOnly.notes.join("\n")).not.toMatch(/converted/);
  });
});
