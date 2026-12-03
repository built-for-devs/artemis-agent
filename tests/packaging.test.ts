// The agent installed as a package in a client repo: where jobs and config are found, and
// what `schedule install` writes there. The agent's own checkout keeps its old behaviour
// from any working directory.
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configCandidates, findConfigFile } from "../src/config.ts";
import { buildPlan, installSchedule, layoutFor, railwayStartCommand } from "../src/hosts/index.ts";
import { cliCommand, cronLines, launchdPlan, type LocalEnv } from "../src/hosts/local/install.ts";
import { netlifyPlan, tomlBlock } from "../src/hosts/netlify/install.ts";
import { CHECKOUT_LAYOUT, dependencyLayout, insideCwd, type PackageLayout } from "../src/hosts/plan.ts";
import { INCLUDE_FILES_MAX, includeGlob, VERCEL_FILES, VERCEL_PACKAGE_FILES, vercelPlan } from "../src/hosts/vercel/install.ts";
import { defineJob } from "../src/job.ts";
import { isJobFileName, jobFiles, jobsDirFor, loadJobs } from "../src/jobs.ts";
import { cliPath, evalFixturesDir, findPackageRoot, findPackageUp, packageRoot, resolveInstalledPackage, resolveJobsDir, runningAsDependency } from "../src/paths.ts";
import { assertCanImport, isTypeStrippingWarning, quietTypeStrippingWarning, typeStrippingEnabled } from "../src/typescript.ts";
import { makeConfig, ROOT } from "./helpers.ts";

const summer = new Date("2026-07-01T12:00:00Z");
const jobs = [defineJob({ name: "hello", skill: "daily-review", schedule: "daily 07:30", tools: ["quiver.read"], timeoutSec: 600, hosted: true })];
const JOB_JSON = JSON.stringify({ name: "hello", skill: "daily-review", schedule: "daily 07:30", tools: ["quiver.read"], timeoutSec: 600, hosted: true });

function tmp(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * A client repo on disk with a stand-in installed package at node_modules/artemis-agent
 * (package.json with the ./package.json export, so Node can resolve it). Returns both paths.
 */
function clientRepo(): { client: string; pkg: string } {
  const client = tmp("artemis-client-");
  writeFileSync(join(client, "package.json"), JSON.stringify({ name: "client-repo", type: "module" }));
  const pkg = join(client, "node_modules", "artemis-agent");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "artemis-agent", exports: { "./package.json": "./package.json" } }));
  return { client, pkg };
}

const CLIENT_LAYOUT = (client: string, pkg: string): PackageLayout => ({
  asDependency: true,
  bundleFiles: ["artemis.config.ts", "jobs/**", "node_modules/artemis-agent/**"],
  packagePath: "node_modules/artemis-agent",
  cli: join(pkg, "dist", "src", "cli.js"),
});

describe("checkout or client repo", () => {
  it("is a client repo only when the package root sits inside node_modules", () => {
    const { client, pkg } = clientRepo();
    expect(runningAsDependency(ROOT)).toBe(false);
    expect(runningAsDependency(packageRoot())).toBe(false);
    expect(runningAsDependency(pkg)).toBe(true);
    expect(runningAsDependency(client)).toBe(false);
  });

  it("counts a file: dependency (a symlink into node_modules) as the checkout it links to", () => {
    const { client } = clientRepo();
    const linked = join(client, "node_modules", "linked-agent");
    symlinkSync(ROOT, linked);
    expect(runningAsDependency(linked)).toBe(false);
  });

  it("keeps the checkout's jobs and config from any working directory", () => {
    const { client } = clientRepo();
    for (const cwd of [ROOT, join(ROOT, "scripts"), join(ROOT, "src", "hosts"), tmp("artemis-cwd-"), client, "/"]) {
      expect(resolveJobsDir({ cwd, root: ROOT, env: {}, compiled: false })).toBe(join(ROOT, "jobs"));
      expect(resolveJobsDir({ cwd, root: ROOT, env: {}, compiled: true })).toBe(join(ROOT, "dist", "jobs"));
      const list = configCandidates(undefined, { cwd, root: ROOT });
      expect(list[0]).toBe(join(cwd, "artemis.config.ts"));
      expect(list).toContain(join(ROOT, "artemis.config.ts"));
      expect(list.at(-1)).toBe(join(ROOT, "artemis.config.example.ts"));
      expect(layoutFor(makeConfig(), { root: ROOT }, cwd).layout).toBe(CHECKOUT_LAYOUT);
    }
  });

  it("uses the client repo's jobs and config from the repo and its subfolders", () => {
    const { client, pkg } = clientRepo();
    for (const cwd of [client, join(client, "sub")]) {
      expect(resolveJobsDir({ cwd, root: pkg, env: {} })).toBe(join(cwd, "jobs"));
      expect(configCandidates(undefined, { cwd, root: pkg })).toEqual([join(cwd, "artemis.config.ts"), join(cwd, "artemis.config.js")]);
    }
  });
});

describe("package root", () => {
  it("walks up from the module to the artemis-agent package.json", () => {
    expect(findPackageUp(join(ROOT, "src", "hosts"))).toBe(ROOT);
    expect(findPackageRoot(join(ROOT, "dist", "src"), "/")).toBe(ROOT);
  });

  it("from a host bundle with no package above it, resolves the installed package from the working directory", () => {
    const { client, pkg } = clientRepo();
    const bundle = tmp("artemis-bundle-");
    expect(findPackageUp(bundle)).toBeUndefined();
    expect(resolveInstalledPackage(client)).toBe(pkg);
    expect(findPackageRoot(bundle, client)).toBe(pkg);
    expect(runningAsDependency(findPackageRoot(bundle, client))).toBe(true);
  });

  it("falls back to the working directory when nothing resolves", () => {
    const bundle = tmp("artemis-bundle-");
    const empty = tmp("artemis-empty-");
    expect(resolveInstalledPackage(empty)).toBeUndefined();
    expect(findPackageRoot(bundle, empty)).toBe(empty);
  });

  it("points at the CLI the artemis bin links to", () => {
    expect(cliPath("/c/node_modules/artemis-agent")).toBe("/c/node_modules/artemis-agent/dist/src/cli.js");
  });
});

describe("jobs directory", () => {
  it("prefers ARTEMIS_JOBS_DIR, then the config's jobsDir", () => {
    const { client, pkg } = clientRepo();
    expect(resolveJobsDir({ cwd: client, root: pkg, env: {}, configured: "agent/jobs" })).toBe(join(client, "agent", "jobs"));
    expect(resolveJobsDir({ cwd: client, root: pkg, env: { ARTEMIS_JOBS_DIR: "/abs/jobs" }, configured: "agent/jobs" })).toBe("/abs/jobs");
    expect(resolveJobsDir({ cwd: ROOT, root: ROOT, env: { ARTEMIS_JOBS_DIR: "custom" } })).toBe(join(ROOT, "custom"));
    expect(jobsDirFor(makeConfig({ jobsDir: "/elsewhere/jobs" }))).toBe("/elsewhere/jobs");
    expect(jobsDirFor(makeConfig())).toBe(join(ROOT, "jobs"));
  });
});

describe("job files", () => {
  it("takes .ts, .mts, .js and .mjs modules and skips helpers, tests and declarations", () => {
    for (const name of ["a.ts", "a.mts", "a.js", "a.mjs", "daily-review.ts"]) expect(isJobFileName(name)).toBe(true);
    for (const name of ["_helpers.ts", "_shared.mjs", ".hidden.ts", "a.test.ts", "a.spec.mjs", "a.test.helper.js", "a.d.ts", "a.d.mts", "a.js.map", "README.md", "a.json"]) {
      expect(isJobFileName(name)).toBe(false);
    }
  });

  it("lists only regular files (or links to them) in the folder", async () => {
    const dir = tmp("artemis-jobs-");
    for (const f of ["b.ts", "a.mjs", "_helpers.ts", "x.test.ts", "y.spec.ts", "z.d.ts"]) writeFileSync(join(dir, f), "");
    mkdirSync(join(dir, "folder.js"));
    symlinkSync(join(dir, "a.mjs"), join(dir, "c.mjs"));
    symlinkSync(join(dir, "missing.mjs"), join(dir, "dangling.mjs"));
    symlinkSync(join(dir, "folder.js"), join(dir, "linked-folder.js"));
    expect(await jobFiles(dir)).toEqual(["a.mjs", "b.ts", "c.mjs"]);
  });

  it("loads a client's jobs, ignoring a helper that would not load, and names a missing folder", async () => {
    const { client } = clientRepo();
    await expect(loadJobs(join(client, "jobs"))).rejects.toThrow(/no jobs folder at .*ARTEMIS_JOBS_DIR or jobsDir/);
    mkdirSync(join(client, "jobs", "nested.mjs"), { recursive: true });
    writeFileSync(join(client, "jobs", "hello.mjs"), `export default ${JOB_JSON};`);
    writeFileSync(join(client, "jobs", "_helpers.mjs"), "throw new Error('a helper must not be loaded as a job');");
    writeFileSync(join(client, "jobs", "hello.test.mjs"), "throw new Error('a test must not be loaded as a job');");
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

  it("drops only Node's type-stripping warning", () => {
    const seen: unknown[][] = [];
    const proc = { emitWarning: ((...args: unknown[]) => void seen.push(args)) as typeof process.emitWarning };
    quietTypeStrippingWarning("/c/jobs/a.mjs", proc);
    proc.emitWarning("Type Stripping is an experimental feature and might change at any time", "ExperimentalWarning");
    expect(seen).toHaveLength(1);
    quietTypeStrippingWarning("/c/jobs/a.ts", proc);
    quietTypeStrippingWarning("/c/jobs/b.ts", proc);
    proc.emitWarning("Type Stripping is an experimental feature and might change at any time", "ExperimentalWarning");
    proc.emitWarning("Type Stripping is an experimental feature and might change at any time", { type: "ExperimentalWarning" });
    proc.emitWarning("WASI is an experimental feature and might change at any time", "ExperimentalWarning");
    proc.emitWarning("something deprecated", "DeprecationWarning");
    expect(seen.map((a) => a[0])).toEqual([
      "Type Stripping is an experimental feature and might change at any time",
      "WASI is an experimental feature and might change at any time",
      "something deprecated",
    ]);
    const err = Object.assign(new Error("Type Stripping is an experimental feature and might change at any time"), { name: "ExperimentalWarning" });
    expect(isTypeStrippingWarning(err, undefined)).toBe(true);
    expect(isTypeStrippingWarning("Type Stripping is an experimental feature", "Warning")).toBe(false);
    expect(isTypeStrippingWarning(42, "ExperimentalWarning")).toBe(false);
  });
});

describe("config lookup", () => {
  const saved = process.env["ARTEMIS_CONFIG"];
  afterEach(() => {
    if (saved === undefined) delete process.env["ARTEMIS_CONFIG"];
    else process.env["ARTEMIS_CONFIG"] = saved;
  });

  it("puts --config and ARTEMIS_CONFIG first, relative to the working directory", () => {
    const { client, pkg } = clientRepo();
    process.env["ARTEMIS_CONFIG"] = "conf/a.ts";
    const list = configCandidates("b.ts", { cwd: client, root: pkg });
    expect(list.slice(0, 2)).toEqual([join(client, "b.ts"), join(client, "conf", "a.ts")]);
  });

  it("finds an explicit config file", () => {
    const dir = tmp("artemis-config-");
    const file = join(dir, "artemis.config.mjs");
    writeFileSync(file, "export default {};");
    expect(findConfigFile(file)).toBe(file);
  });
});

describe("eval fixtures", () => {
  it("defaults to the checkout's fixtures and requires --fixtures in a client repo", () => {
    const { client, pkg } = clientRepo();
    expect(evalFixturesDir(undefined, ROOT)).toBe(join(ROOT, "fixtures", "workspace"));
    expect(evalFixturesDir("my-fixtures", pkg, client)).toBe(join(client, "my-fixtures"));
    expect(() => evalFixturesDir(undefined, pkg, client)).toThrow(/needs --fixtures <dir> in a client repo/);
  });
});

describe("schedule install in a client repo", () => {
  const env: LocalEnv = { home: "/Users/op", cwd: "/srv/client", uid: 501, shell: "/bin/zsh", machineTz: "UTC", now: summer };
  const cli = "/srv/client/node_modules/artemis-agent/dist/src/cli.js";

  it("runs the installed package's CLI by absolute path from launchd and cron", () => {
    expect(cliCommand({})).toBe("node dist/src/cli.js");
    expect(cliCommand({ cli })).toBe(`node '${cli}'`);
    const plist = launchdPlan(makeConfig(), jobs, { ...env, cli }, false).writes[0]!.content;
    expect(plist).toContain(`cd '/srv/client' &amp;&amp; exec node '${cli}' 'run' 'hello'`);
    expect(plist).not.toContain("node dist/src/cli.js");
    expect(cronLines(makeConfig(), jobs, { ...env, cli }).join("\n")).toContain(`exec node '\\''${cli}'\\'' '\\''run'\\'' '\\''hello'\\''`);
  });

  it("follows a package hoisted outside the repo for local runs, and names it for hosted bundles", () => {
    const { layout, notes } = dependencyLayout("/ws/apps/client", { configFile: "/ws/apps/client/artemis.config.ts", jobsDir: "/ws/apps/client/jobs", packageDir: "/ws/node_modules/artemis-agent" });
    expect(layout.cli).toBe("/ws/node_modules/artemis-agent/dist/src/cli.js");
    expect(layout.bundleFiles).toEqual(["artemis.config.ts", "jobs/**"]);
    expect(notes.join("\n")).toMatch(/\/ws\/node_modules\/artemis-agent is outside \/ws\/apps\/client, so hosted functions cannot load the agent/);
  });

  it("writes Vercel functions that import the installed package and bundle the config and jobs", () => {
    const { client, pkg } = clientRepo();
    const layout = CLIENT_LAYOUT(client, pkg);
    const plan = vercelPlan(makeConfig(), jobs, { cwd: "/c", now: summer, uninstall: false, layout });
    expect(plan.writes.find((w) => w.path === "/c/api/cron/[job].js")!.content).toContain('export { GET } from "artemis-agent/hosts/vercel";');
    expect(plan.writes.find((w) => w.path === "/c/api/hooks/deploy.js")!.content).toContain('export { POST } from "artemis-agent/hosts/vercel";');
    const json = JSON.parse(plan.writes.find((w) => w.path === "/c/vercel.json")!.content);
    expect(json.functions["api/**/*.js"].includeFiles).toBe("{artemis.config.ts,jobs/**,node_modules/artemis-agent/**}");
    expect(json.buildCommand).toBeUndefined();
    const kept = vercelPlan(makeConfig(), jobs, { cwd: "/c", now: summer, uninstall: false, layout, current: JSON.stringify({ buildCommand: "npm run check" }) });
    expect(JSON.parse(kept.writes.at(-1)!.content).buildCommand).toBe("npm run check");
    const un = vercelPlan(makeConfig(), jobs, { cwd: "/c", now: summer, uninstall: true, layout });
    expect(un.removes).toEqual(["/c/api/cron/[job].js", "/c/api/hooks/deploy.js"]);
  });

  it("refuses an includeFiles glob longer than Vercel's 256 characters", () => {
    expect(includeGlob(["a"])).toBe("a");
    const long = ["artemis.config.ts", `${"deep/".repeat(50)}jobs/**`, "node_modules/artemis-agent/**"];
    expect(() => includeGlob(long)).toThrow(new RegExp(`Vercel allows ${INCLUDE_FILES_MAX}.*Nothing was written`));
    const { client, pkg } = clientRepo();
    expect(() => buildPlan(makeConfig({ host: "vercel", jobsDir: `${"deep/".repeat(50)}jobs` }), jobs, { dryRun: true, uninstall: false, cwd: client, root: pkg, now: summer })).toThrow(/includeFiles would be/);
  });

  it("keeps the checkout's Vercel files on the built dist/", () => {
    const plan = vercelPlan(makeConfig(), jobs, { cwd: "/p", now: summer, uninstall: false });
    const json = JSON.parse(plan.writes.at(-1)!.content);
    expect(json.buildCommand).toBe("npm run build");
    expect(json.functions["api/**/*.js"].includeFiles).toBe("dist/**");
    expect(VERCEL_FILES["api/cron/[job].js"]).toContain("../../dist/src/hosts/vercel/handler.js");
    expect(VERCEL_PACKAGE_FILES["api/cron/[job].js"]).not.toContain("dist/");
  });

  it("writes Netlify functions that import the installed package, with no build step", () => {
    const { client, pkg } = clientRepo();
    const layout = CLIENT_LAYOUT(client, pkg);
    const plan = netlifyPlan(makeConfig(), jobs, { cwd: "/n", now: summer, uninstall: false, layout });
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

  it("detects a client repo from the package root and bundles its config file and jobs folder", () => {
    const { client, pkg } = clientRepo();
    const cfg = makeConfig({ host: "vercel" });
    expect(layoutFor(cfg, {}, client).layout).toBe(CHECKOUT_LAYOUT);
    expect(layoutFor(cfg, { root: pkg }, client).layout).toEqual(CLIENT_LAYOUT(client, pkg));
    const plan = buildPlan(cfg, jobs, { dryRun: true, uninstall: false, cwd: client, root: pkg, now: summer, configFile: join(client, "config", "artemis.config.ts") });
    expect(JSON.parse(plan.writes.at(-1)!.content).functions["api/**/*.js"].includeFiles).toBe("{config/artemis.config.ts,jobs/**,node_modules/artemis-agent/**}");
    const local = installSchedule(makeConfig(), jobs, { dryRun: true, uninstall: false, cwd: client, root: pkg, platform: "darwin", local: { ...env, cwd: client }, now: summer });
    expect(local).toContain(`exec node '${join(pkg, "dist", "src", "cli.js")}' 'run' 'hello'`);
  });

  it("names a config or jobs folder outside the repo, which hosted functions cannot load", () => {
    expect(insideCwd("/c", "/c")).toBeUndefined();
    expect(insideCwd("/c", "/c/a/b")).toBe("a/b");
    const { client, pkg } = clientRepo();
    const plan = buildPlan(makeConfig({ host: "netlify", jobsDir: "/shared/jobs" }), jobs, { dryRun: true, uninstall: false, cwd: client, root: pkg, now: summer, configFile: "/etc/artemis.config.ts" });
    expect(plan.notes.join("\n")).toMatch(/\/shared\/jobs is outside/);
    expect(plan.notes.join("\n")).toMatch(/\/etc\/artemis\.config\.ts is outside/);
  });

  it("prints Railway's start command for the checkout and for the installed package", () => {
    const { client, pkg } = clientRepo();
    expect(railwayStartCommand(CHECKOUT_LAYOUT)).toBe("node dist/src/hosts/railway/server.js");
    expect(railwayStartCommand(CLIENT_LAYOUT(client, pkg))).toBe("node node_modules/artemis-agent/dist/src/hosts/railway/server.js");
    expect(installSchedule(makeConfig({ host: "railway" }), jobs, { dryRun: true, uninstall: false, cwd: client, root: pkg })).toContain("node_modules/artemis-agent/dist/src/hosts/railway/server.js");
    expect(installSchedule(makeConfig({ host: "railway" }), jobs, { dryRun: true, uninstall: false, cwd: client })).toContain("`node dist/src/hosts/railway/server.js`");
  });
});

