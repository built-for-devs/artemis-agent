// The agent installed as a package in a client repo: where jobs and config are found, and
// what `schedule install` writes there. The agent's own checkout keeps its old behaviour.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configCandidates, findConfigFile } from "../src/config.ts";
import { buildPlan, installSchedule, layoutFor, railwayStartCommand } from "../src/hosts/index.ts";
import { cliCommand, cronLines, launchdPlan, type LocalEnv } from "../src/hosts/local/install.ts";
import { netlifyPlan, tomlBlock } from "../src/hosts/netlify/install.ts";
import { CHECKOUT_LAYOUT, dependencyLayout, insideCwd, type PackageLayout } from "../src/hosts/plan.ts";
import { includeGlob, VERCEL_FILES, VERCEL_PACKAGE_FILES, vercelPlan } from "../src/hosts/vercel/install.ts";
import { defineJob } from "../src/job.ts";
import { jobFiles, jobsDirFor, loadJobs } from "../src/jobs.ts";
import { packageRoot, resolveJobsDir, runningAsDependency } from "../src/paths.ts";
import { assertCanImport, typeStrippingEnabled } from "../src/typescript.ts";
import { makeConfig, ROOT } from "./helpers.ts";

const summer = new Date("2026-07-01T12:00:00Z");
const jobs = [defineJob({ name: "hello", skill: "daily-review", schedule: "daily 07:30", tools: ["quiver.read"], timeoutSec: 600, hosted: true })];

/** A client repo on disk: package.json named client-repo, no agent source. */
function clientRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "artemis-client-")));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "client-repo", type: "module" }));
  return dir;
}

const CLIENT: PackageLayout = { asDependency: true, bundleFiles: ["artemis.config.ts", "jobs/**", "node_modules/artemis-agent/**"] };

describe("checkout or client repo", () => {
  it("treats the agent's package root, or any folder named artemis-agent, as the checkout", () => {
    expect(runningAsDependency(ROOT)).toBe(false);
    expect(runningAsDependency(packageRoot(), packageRoot())).toBe(false);
    const fork = mkdtempSync(join(tmpdir(), "artemis-fork-"));
    writeFileSync(join(fork, "package.json"), JSON.stringify({ name: "artemis-agent" }));
    expect(runningAsDependency(fork, ROOT)).toBe(false);
    expect(runningAsDependency(clientRepo(), ROOT)).toBe(true);
    const broken = mkdtempSync(join(tmpdir(), "artemis-broken-"));
    writeFileSync(join(broken, "package.json"), "{ not json");
    expect(runningAsDependency(broken, ROOT)).toBe(true);
    expect(runningAsDependency("/no/such/dir", ROOT)).toBe(true);
  });
});

describe("jobs directory", () => {
  it("keeps jobs/ (source) or dist/jobs (built) in the agent's checkout", () => {
    expect(resolveJobsDir({ cwd: ROOT, root: ROOT, env: {}, compiled: false })).toBe(join(ROOT, "jobs"));
    expect(resolveJobsDir({ cwd: ROOT, root: ROOT, env: {}, compiled: true })).toBe(join(ROOT, "dist", "jobs"));
  });

  it("uses ./jobs in a client repo, then the config's jobsDir, then ARTEMIS_JOBS_DIR", () => {
    const client = clientRepo();
    expect(resolveJobsDir({ cwd: client, root: ROOT, env: {} })).toBe(join(client, "jobs"));
    expect(resolveJobsDir({ cwd: client, root: ROOT, env: {}, configured: "agent/jobs" })).toBe(join(client, "agent", "jobs"));
    expect(resolveJobsDir({ cwd: client, root: ROOT, env: { ARTEMIS_JOBS_DIR: "/abs/jobs" }, configured: "agent/jobs" })).toBe("/abs/jobs");
    expect(resolveJobsDir({ cwd: ROOT, root: ROOT, env: { ARTEMIS_JOBS_DIR: "custom" } })).toBe(join(ROOT, "custom"));
  });

  it("reads jobsDir from a loaded config", () => {
    expect(jobsDirFor(makeConfig({ jobsDir: "/elsewhere/jobs" }))).toBe("/elsewhere/jobs");
    expect(jobsDirFor(makeConfig())).toBe(join(ROOT, "jobs"));
  });

  it("loads TypeScript and JavaScript job files and skips declarations and maps", () => {
    expect(jobFiles(["b.ts", "a.mjs", "c.js", "d.d.ts", "e.d.mts", "c.js.map", "f.mts", "README.md"])).toEqual(["a.mjs", "b.ts", "c.js", "f.mts"]);
  });

  it("loads a client's job files and names a missing folder", async () => {
    const client = clientRepo();
    await expect(loadJobs(join(client, "jobs"))).rejects.toThrow(/no jobs folder at .*ARTEMIS_JOBS_DIR or jobsDir/);
    mkdirSync(join(client, "jobs"));
    writeFileSync(join(client, "jobs", "hello.mjs"), `export default ${JSON.stringify({ name: "hello", skill: "daily-review", schedule: "daily 07:30", tools: ["quiver.read"], timeoutSec: 600, hosted: true })};`);
    writeFileSync(join(client, "jobs", "hello.d.ts"), "export {};");
    expect([...(await loadJobs(join(client, "jobs"))).keys()]).toEqual(["hello"]);
  });
});

describe("TypeScript files under compiled JavaScript", () => {
  it("reports type stripping from process.features", () => {
    expect(typeStrippingEnabled({ typescript: "strip" })).toBe(true);
    expect(typeStrippingEnabled({ typescript: "transform" })).toBe(true);
    expect(typeStrippingEnabled({ typescript: false })).toBe(false);
    expect(typeStrippingEnabled({})).toBe(false);
  });

  it("names the Node version when a TypeScript file cannot be loaded", () => {
    const off = { compiled: true, features: {}, nodeVersion: "22.15.0" };
    expect(() => assertCanImport("/c/jobs/a.ts", off)).toThrow(/Node\.js 22\.15\.0 does not strip types\. Use Node\.js 22\.18\.0 or later/);
    expect(() => assertCanImport("/c/jobs/a.mjs", off)).not.toThrow();
    expect(() => assertCanImport("/c/jobs/a.ts", { compiled: false, features: {} })).not.toThrow();
    expect(() => assertCanImport("/c/jobs/a.ts", { compiled: true, features: { typescript: "strip" } })).not.toThrow();
  });
});

describe("config lookup", () => {
  const saved = process.env["ARTEMIS_CONFIG"];
  afterEach(() => {
    if (saved === undefined) delete process.env["ARTEMIS_CONFIG"];
    else process.env["ARTEMIS_CONFIG"] = saved;
  });

  it("tries only the client's own files in a client repo", () => {
    delete process.env["ARTEMIS_CONFIG"];
    const client = clientRepo();
    expect(configCandidates(undefined, { cwd: client, root: ROOT })).toEqual([join(client, "artemis.config.ts"), join(client, "artemis.config.js")]);
    process.env["ARTEMIS_CONFIG"] = "conf/a.ts";
    expect(configCandidates("b.ts", { cwd: client, root: ROOT })[0]).toBe(join(client, "b.ts"));
    expect(configCandidates("b.ts", { cwd: client, root: ROOT })[1]).toBe(join(client, "conf", "a.ts"));
  });

  it("keeps the checkout's fallbacks to the package config and the example", () => {
    delete process.env["ARTEMIS_CONFIG"];
    const list = configCandidates(undefined, { cwd: ROOT, root: ROOT });
    expect(list.at(-1)).toBe(join(ROOT, "artemis.config.example.ts"));
  });

  it("finds an explicit config file", () => {
    const client = clientRepo();
    const file = join(client, "artemis.config.mjs");
    writeFileSync(file, "export default {};");
    expect(findConfigFile(file)).toBe(file);
  });
});

describe("schedule install in a client repo", () => {
  const env: LocalEnv = { home: "/Users/op", cwd: "/srv/client", uid: 501, shell: "/bin/zsh", machineTz: "UTC", now: summer };

  it("runs the package's artemis bin from launchd and cron", () => {
    expect(cliCommand({})).toBe("node dist/src/cli.js");
    expect(cliCommand({ asDependency: true })).toBe("./node_modules/.bin/artemis");
    const plist = launchdPlan(makeConfig(), jobs, { ...env, asDependency: true }, false).writes[0]!.content;
    expect(plist).toContain("cd '/srv/client' &amp;&amp; exec ./node_modules/.bin/artemis 'run' 'hello'");
    expect(plist).not.toContain("dist/src/cli.js");
    expect(cronLines(makeConfig(), jobs, { ...env, asDependency: true }).join("\n")).toContain("exec ./node_modules/.bin/artemis '\\''run'\\'' '\\''hello'\\''");
  });

  it("writes Vercel functions that import the installed package and bundle the config and jobs", () => {
    const plan = vercelPlan(makeConfig(), jobs, { cwd: "/c", now: summer, uninstall: false, layout: CLIENT });
    expect(plan.writes.find((w) => w.path === "/c/api/cron/[job].js")!.content).toContain('export { GET } from "artemis-agent/hosts/vercel";');
    expect(plan.writes.find((w) => w.path === "/c/api/hooks/deploy.js")!.content).toContain('export { POST } from "artemis-agent/hosts/vercel";');
    const json = JSON.parse(plan.writes.find((w) => w.path === "/c/vercel.json")!.content);
    expect(json.functions["api/**/*.js"].includeFiles).toBe("{artemis.config.ts,jobs/**,node_modules/artemis-agent/**}");
    expect(json.buildCommand).toBeUndefined();
    const kept = vercelPlan(makeConfig(), jobs, { cwd: "/c", now: summer, uninstall: false, layout: CLIENT, current: JSON.stringify({ buildCommand: "npm run check" }) });
    expect(JSON.parse(kept.writes.at(-1)!.content).buildCommand).toBe("npm run check");
    const un = vercelPlan(makeConfig(), jobs, { cwd: "/c", now: summer, uninstall: true, layout: CLIENT });
    expect(un.removes).toEqual(["/c/api/cron/[job].js", "/c/api/hooks/deploy.js"]);
  });

  it("keeps the checkout's Vercel files on the built dist/", () => {
    const plan = vercelPlan(makeConfig(), jobs, { cwd: "/p", now: summer, uninstall: false });
    const json = JSON.parse(plan.writes.at(-1)!.content);
    expect(json.buildCommand).toBe("npm run build");
    expect(json.functions["api/**/*.js"].includeFiles).toBe("dist/**");
    expect(VERCEL_FILES["api/cron/[job].js"]).toContain("../../dist/src/hosts/vercel/handler.js");
    expect(VERCEL_PACKAGE_FILES["api/cron/[job].js"]).not.toContain("dist/");
    expect(includeGlob(["a"])).toBe("a");
  });

  it("writes Netlify functions that import the installed package, with no build step", () => {
    const plan = netlifyPlan(makeConfig(), jobs, { cwd: "/n", now: summer, uninstall: false, layout: CLIENT });
    for (const w of plan.writes.filter((x) => x.path.endsWith(".mjs"))) {
      expect(w.content).toContain('from "artemis-agent/hosts/netlify"');
      expect(w.content).not.toContain("dist/");
    }
    const toml = plan.writes.at(-1)!.content;
    expect(toml).not.toContain("[build]");
    expect(toml).toContain('included_files = ["artemis.config.ts", "jobs/**", "node_modules/artemis-agent/**"]');
    expect(tomlBlock().join("\n")).toContain('command = "npm run build"');
    expect(tomlBlock().join("\n")).toContain('included_files = ["dist/**"]');
  });

  it("detects a client repo and bundles its config file and jobs folder", () => {
    const client = clientRepo();
    const cfg = makeConfig({ host: "vercel" });
    expect(layoutFor(cfg, {}, ROOT).layout).toBe(CHECKOUT_LAYOUT);
    expect(layoutFor(cfg, { layout: CLIENT }, ROOT).layout).toBe(CLIENT);
    expect(layoutFor(cfg, {}, client).layout).toEqual(CLIENT);
    const plan = buildPlan(cfg, jobs, { dryRun: true, uninstall: false, cwd: client, now: summer, configFile: join(client, "config", "artemis.config.ts") });
    expect(JSON.parse(plan.writes.at(-1)!.content).functions["api/**/*.js"].includeFiles).toBe("{config/artemis.config.ts,jobs/**,node_modules/artemis-agent/**}");
    const local = installSchedule(makeConfig(), jobs, { dryRun: true, uninstall: false, cwd: client, platform: "darwin", local: { ...env, cwd: client }, now: summer });
    expect(local).toContain("exec ./node_modules/.bin/artemis");
  });

  it("names a config or jobs folder outside the repo, which hosted functions cannot load", () => {
    const { layout, notes } = dependencyLayout("/c", "/etc/artemis.config.ts", "/shared/jobs");
    expect(layout.bundleFiles).toEqual(["node_modules/artemis-agent/**"]);
    expect(notes.join("\n")).toMatch(/artemis\.config\.ts is outside \/c/);
    expect(notes.join("\n")).toMatch(/shared\/jobs is outside \/c/);
    expect(insideCwd("/c", "/c")).toBeUndefined();
    expect(insideCwd("/c", "/c/a/b")).toBe("a/b");
    const client = clientRepo();
    const plan = buildPlan(makeConfig({ host: "netlify", jobsDir: "/shared/jobs" }), jobs, { dryRun: true, uninstall: false, cwd: client, now: summer });
    expect(plan.notes.join("\n")).toMatch(/shared\/jobs is outside/);
  });

  it("prints Railway's start command for the checkout and for the installed package", () => {
    expect(railwayStartCommand(CHECKOUT_LAYOUT)).toBe("node dist/src/hosts/railway/server.js");
    expect(railwayStartCommand(CLIENT)).toBe("node node_modules/artemis-agent/dist/src/hosts/railway/server.js");
    const client = clientRepo();
    expect(installSchedule(makeConfig({ host: "railway" }), jobs, { dryRun: true, uninstall: false, cwd: client })).toContain("node_modules/artemis-agent/dist/src/hosts/railway/server.js");
  });
});
