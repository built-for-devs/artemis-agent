// End to end: pack this repo, install the tarball into a temporary client repo that holds
// only jobs/, artemis.config.ts and package.json, then run the installed `artemis` bin
// there. Proves the job and config are found, the TypeScript job loads through Node's type
// stripping, the public types resolve, and schedule install points host files at the package.
import { execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { typeStrippingEnabled } from "../src/typescript.ts";
import { ROOT } from "./helpers.ts";

const SETUP_TIMEOUT_MS = 300_000;
const STEP_TIMEOUT_MS = 60_000;

const JOB = `import { defineJob, type JobContext } from "artemis-agent";

const today = (ctx: JobContext): string => ctx.now.toISOString().slice(0, 10);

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

let work: string;
let client: string;
let bin: string;

function run(cmd: string, args: string[], opts: ExecFileSyncOptions = {}): string {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: STEP_TIMEOUT_MS * 4, ...opts }) as string;
}

/** Runs the client's installed artemis bin, with a stub crontab first on PATH so nothing real is read. */
function artemis(args: string[], extraEnv: Record<string, string> = {}): string {
  return run(bin, args, {
    cwd: client,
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

describe.skipIf(!typeStrippingEnabled())("client repo with artemis-agent installed as a package", () => {
  beforeAll(() => {
    work = realpathSync(mkdtempSync(join(tmpdir(), "artemis-e2e-")));
    client = join(work, "client");
    const packDir = join(work, "pack");
    mkdirSync(packDir);
    // npm pack runs the prepare script, which builds dist/ just as a GitHub install does.
    run("npm", ["pack", "--pack-destination", packDir, "--silent"], { cwd: ROOT });
    const tarball = readdirSync(packDir).find((f) => f.endsWith(".tgz"));
    if (!tarball) throw new Error("npm pack wrote no tarball");

    mkdirSync(join(client, "jobs"), { recursive: true });
    writeFileSync(
      join(client, "package.json"),
      JSON.stringify({ name: "e2e-client", private: true, type: "module", dependencies: { "artemis-agent": `file:${join(packDir, tarball)}` } }, null, 2),
    );
    writeFileSync(join(client, "jobs", "client-hello.ts"), JOB);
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

  it("schedules the local entries through the package's artemis bin", () => {
    const out = artemis(["schedule", "install", "--dry-run"], { ARTEMIS_HOST: "local" });
    expect(out).toContain(`exec ./node_modules/.bin/artemis`);
    expect(out).toContain("client-hello");
    expect(out).not.toContain("dist/src/cli.js");
  }, STEP_TIMEOUT_MS);

  it("resolves the Vercel and Netlify entry points through the package exports", () => {
    const probe = `await import("artemis-agent/hosts/vercel").then((m) => console.log(typeof m.GET, typeof m.POST));
await import("artemis-agent/hosts/netlify").then((m) => console.log(typeof m.runBackground, typeof m.deployHook, typeof m.enqueue));`;
    const out = run(process.execPath, ["--input-type=module", "-e", probe], { cwd: client });
    expect(out.trim().split("\n")).toEqual(["function function", "function function function"]);
  }, STEP_TIMEOUT_MS);
});
