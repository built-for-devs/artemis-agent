// End to end: pack this repo, install the tarball into a temporary client repo that holds
// only jobs/, artemis.config.ts and package.json, then run the installed `artemis` bin
// there. Proves the job and config are found, the TypeScript job loads through Node's type
// stripping, the public types resolve, and schedule install points host files at the package.
//
// The install fetches the package's dependencies from the npm registry. In CI (CI set) the
// suite always runs. Elsewhere it is skipped, with a message, when `npm ping` cannot reach
// the registry. ARTEMIS_E2E=1 forces it on; ARTEMIS_E2E=0 turns it off.
import { execFileSync, spawnSync, type ExecFileSyncOptions } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { typeStrippingEnabled } from "../src/typescript.ts";
import { ROOT } from "./helpers.ts";

const SETUP_TIMEOUT_MS = 300_000;
const STEP_TIMEOUT_MS = 60_000;

// A helper beside the jobs: imported with its .ts extension, never loaded as a job.
const HELPER = `import type { JobContext } from "artemis-agent";

export const today = (ctx: JobContext): string => ctx.now.toISOString().slice(0, 10);
`;

const JOB = `import { defineJob } from "artemis-agent";
import { today } from "./_helpers.ts";

export default defineJob({
  name: "client-hello",
  skill: "daily-review",
  schedule: "daily 07:30",
  tools: ["quiver.read"],
  timeoutSec: 300,
  hosted: true,
  pre: async (ctx) => ({ date: today(ctx) }),
});
`;

const CONFIG = `import { defineConfig, env } from "artemis-agent";

export default defineConfig({
  quiver: { url: env("QUIVER_MCP_URL") ?? "https://quiver.test/api/mcp", key: env("QUIVER_AGENT_KEY") ?? "" },
  models: { provider: "anthropic", keys: { anthropic: env("ANTHROPIC_API_KEY") } },
  host: (env("ARTEMIS_HOST") as "local" | "vercel" | undefined) ?? "local",
  timezone: "UTC",
});
`;

// A wrong field must fail the typecheck, so the types are real and not \`any\`.
const TYPE_PROBE = `import { defineJob } from "artemis-agent";

// @ts-expect-error timeoutSec is a number
defineJob({ name: "x", skill: "x", schedule: "daily 07:00", tools: ["quiver.read"], timeoutSec: "300", hosted: true });
`;

const TSCONFIG = {
  compilerOptions: {
    target: "ES2023",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    noEmit: true,
    allowImportingTsExtensions: true,
    skipLibCheck: true,
    types: [],
  },
  include: ["jobs", "artemis.config.ts", "type-probe.ts"],
};

/** Why the suite is skipped, or undefined to run it. */
function skipReason(): string | undefined {
  if (!typeStrippingEnabled()) return `Node.js ${process.versions.node} does not strip types`;
  const flag = process.env["ARTEMIS_E2E"];
  if (flag === "0") return "ARTEMIS_E2E=0";
  if (flag === "1" || process.env["CI"]) return undefined;
  const ping = spawnSync("npm", ["ping"], { stdio: "ignore", timeout: 15_000 });
  return ping.status === 0 ? undefined : "the npm registry is unreachable (npm ping failed); set ARTEMIS_E2E=1 to run it anyway";
}

const SKIP = skipReason();
if (SKIP) process.stderr.write(`skipping the client-repo end-to-end test: ${SKIP}\n`);

/** The files npm pack needs, copied so the build writes dist/ in the copy, not in this repo. */
const PACK_SOURCES = ["package.json", "tsconfig.json", "tsconfig.build.json", "README.md", "LICENSE", "artemis.config.example.ts", "src", "jobs"];

let work: string;
let client: string;
let bin: string;

function run(cmd: string, args: string[], opts: ExecFileSyncOptions = {}): string {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: STEP_TIMEOUT_MS * 4, ...opts }) as string;
}

/** Runs the client's installed artemis bin, with a stub crontab first on PATH so nothing real is read. */
function artemis(args: string[], extraEnv: Record<string, string> = {}): string {
  const res = artemisRaw(args, extraEnv);
  if (res.status !== 0) throw new Error(`artemis ${args.join(" ")} exited ${res.status}: ${res.stderr}`);
  expect(res.stderr).not.toContain("Type Stripping");
  return res.stdout;
}

function artemisRaw(args: string[], extraEnv: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(bin, args, {
    cwd: client,
    encoding: "utf8",
    timeout: STEP_TIMEOUT_MS,
    env: {
      ...process.env,
      PATH: `${join(work, "stub-bin")}:${process.env["PATH"] ?? ""}`,
      QUIVER_MCP_URL: "https://quiver.test/api/mcp",
      QUIVER_AGENT_KEY: "qk_e2e_agent_key",
      ANTHROPIC_API_KEY: "sk-ant-e2e-key-000000",
      ARTEMIS_CONFIG: "",
      ARTEMIS_JOBS_DIR: "",
      ...extraEnv,
    },
  });
}

describe.skipIf(SKIP !== undefined)("client repo with artemis-agent installed as a package", () => {
  beforeAll(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "artemis-e2e-")));
    client = join(work, "client");
    const packDir = join(work, "pack");
    const source = join(work, "source");
    mkdirSync(packDir);
    for (const entry of PACK_SOURCES) cpSync(join(ROOT, entry), join(source, entry), { recursive: true });
    symlinkSync(join(ROOT, "node_modules"), join(source, "node_modules"));
    // npm pack runs the prepare script, which builds dist/ just as a GitHub install does.
    run("npm", ["pack", "--pack-destination", packDir, "--silent"], { cwd: source });
    const tarball = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
    if (!tarball) throw new Error("npm pack wrote no tarball");

    mkdirSync(join(client, "jobs"), { recursive: true });
    writeFileSync(
      join(client, "package.json"),
      JSON.stringify({ name: "e2e-client", private: true, type: "module", dependencies: { "artemis-agent": `file:${join(packDir, tarball)}` } }, null, 2),
    );
    writeFileSync(join(client, "jobs", "client-hello.ts"), JOB);
    writeFileSync(join(client, "jobs", "_helpers.ts"), HELPER);
    writeFileSync(join(client, "jobs", "client-hello.test.ts"), "throw new Error('a test file must not load as a job');\n");
    writeFileSync(join(client, "artemis.config.ts"), CONFIG);
    writeFileSync(join(client, "type-probe.ts"), TYPE_PROBE);
    writeFileSync(join(client, "tsconfig.json"), JSON.stringify(TSCONFIG, null, 2));
    run("npm", ["install", "--no-audit", "--no-fund", "--prefer-offline", "--ignore-scripts"], { cwd: client });
    bin = join(client, "node_modules", ".bin", "artemis");

    mkdirSync(join(work, "stub-bin"));
    writeFileSync(join(work, "stub-bin", "crontab"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(work, "stub-bin", "crontab"), 0o755);
  }, SETUP_TIMEOUT_MS);

  afterAll(() => {
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it("installs the package without the agent's source or shipped jobs", () => {
    const pkg = join(client, "node_modules", "artemis-agent");
    expect(readdirSync(pkg).sort()).toEqual(["LICENSE", "README.md", "dist", "package.json"]);
    expect(readdirSync(join(pkg, "dist"))).toEqual(["src"]);
  });

  it("loads the client's config and its TypeScript job", () => {
    const out = artemis(["jobs"]);
    expect(out).toContain(`config ${join(client, "artemis.config.ts")}`);
    expect(out).toContain(`jobs   ${join(client, "jobs")}`);
    expect(out).toMatch(/^client-hello\tdaily 07:30\thosted\tskill daily-review$/m);
    expect(out).not.toContain("weekly-report");
  }, STEP_TIMEOUT_MS);

  it("reads the jobs folder from ARTEMIS_JOBS_DIR", () => {
    mkdirSync(join(client, "other-jobs"), { recursive: true });
    writeFileSync(join(client, "other-jobs", "other.ts"), JOB.replace("client-hello", "client-other"));
    writeFileSync(join(client, "other-jobs", "_helpers.ts"), HELPER);
    const out = artemis(["jobs"], { ARTEMIS_JOBS_DIR: "other-jobs" });
    expect(out).toContain(`jobs   ${join(client, "other-jobs")}`);
    expect(out).toMatch(/^client-other\t/m);
  }, STEP_TIMEOUT_MS);

  it("resolves the package's types from the client repo", () => {
    expect(() => run(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(client, "tsconfig.json")], { cwd: client })).not.toThrow();
  }, STEP_TIMEOUT_MS);

  it("writes Vercel functions that import the installed package", () => {
    const out = artemis(["schedule", "install", "--dry-run"], { ARTEMIS_HOST: "vercel" });
    expect(out).toContain(`write ${join(client, "api", "cron", "[job].js")}\n// Written by artemis schedule install.`);
    expect(out).toContain('export { GET } from "artemis-agent/hosts/vercel";');
    expect(out).toContain('export { POST } from "artemis-agent/hosts/vercel";');
    expect(out).toContain('"includeFiles": "{artemis.config.ts,jobs/**,node_modules/artemis-agent/**}"');
    expect(out).toContain('"path": "/api/cron/client-hello"');
    expect(out).not.toContain("dist/src");
    expect(out).not.toContain("buildCommand");
  }, STEP_TIMEOUT_MS);

  it("schedules the local entries through the installed package's CLI", () => {
    const out = artemis(["schedule", "install", "--dry-run"], { ARTEMIS_HOST: "local" });
    const cli = join(client, "node_modules", "artemis-agent", "dist", "src", "cli.js");
    // launchd writes the line XML-escaped; cron writes it shell-quoted inside $SHELL -lc '...'.
    expect(out).toContain(process.platform === "darwin" ? `exec node '${cli}' 'run' 'client-hello'` : `exec node '\\''${cli}'\\'' '\\''run'\\''`);
    expect(out).toContain("client-hello");
    expect(out).not.toContain("exec node dist/src/cli.js");
  }, STEP_TIMEOUT_MS);

  it("asks for --fixtures before eval runs in a client repo", () => {
    const res = artemisRaw(["eval", "daily-review"], { ARTEMIS_SKILLS_DIR: client });
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("artemis eval needs --fixtures <dir> in a client repo");
  }, STEP_TIMEOUT_MS);

  it("resolves the Vercel and Netlify entry points through the package exports", () => {
    const probe = `await import("artemis-agent/hosts/vercel").then((m) => console.log(typeof m.GET, typeof m.POST));
await import("artemis-agent/hosts/netlify").then((m) => console.log(typeof m.runBackground, typeof m.deployHook, typeof m.enqueue));`;
    const out = run(process.execPath, ["--input-type=module", "-e", probe], { cwd: client });
    expect(out.trim().split("\n")).toEqual(["function function", "function function function"]);
  }, STEP_TIMEOUT_MS);
});
