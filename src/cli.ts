#!/usr/bin/env node
// artemis: doctor, jobs, run, carryout, schedule install, report, logs, eval, report-bug.
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { Command } from "commander";
import { handleCliCrash } from "./bugs/crash.ts";
import { BugReporter } from "./bugs/reporter.ts";
import { doctor, doctorExitCode, formatChecks } from "./commands/doctor.ts";
import { formatBugPreview, lastBugReport, sendBugReport } from "./commands/report-bug.ts";
import { findRunLog, followLog, printLog } from "./commands/logs.ts";
import { buildReport, formatReport } from "./commands/report.ts";
import { findConfigFile, loadConfig } from "./config.ts";
import { errorMessage } from "./errors.ts";
import { evalSkill, formatEvalResult } from "./eval/index.ts";
import { installSchedule } from "./hosts/index.ts";
import { jobsDirFor, loadJobs } from "./jobs.ts";
import { evalFixturesDir } from "./paths.ts";
import { connectQuiver, runCarryoutCycle, runNamedJob } from "./runtime.ts";
import { Catalog } from "./skills/catalog.ts";

const out = (s: string): void => {
  process.stdout.write(`${s}\n`);
};

const program = new Command()
  .name("artemis")
  .description("Runs Artemis skills, loaded from Quiver over MCP, unattended and carries out answered decisions.")
  .option("-c, --config <path>", "config file (default artemis.config.ts)");

const config = () => loadConfig(program.opts<{ config?: string }>().config);

program
  .command("doctor")
  .description("check what the jobs need: config, Quiver key and context, model keys, Treg, connectors, skills, host and telemetry (exits 1 only on FAIL)")
  .action(async () => {
    const cfg = await config();
    const checks = await doctor(cfg, [...(await loadJobs(jobsDirFor(cfg))).values()], { connectQuiver: () => connectQuiver(cfg) });
    out(formatChecks(checks));
    // Only FAIL lines (a loaded job can't run) fail doctor; WARN lines don't.
    process.exitCode = doctorExitCode(checks);
  });

program
  .command("jobs")
  .description("list the jobs the agent loads, with the config file and jobs folder it read")
  .action(async () => {
    const explicit = program.opts<{ config?: string }>().config;
    const cfg = await loadConfig(explicit);
    const dir = jobsDirFor(cfg);
    const jobs = [...(await loadJobs(dir)).values()];
    out(`config ${findConfigFile(explicit)}`);
    out(`jobs   ${dir}`);
    for (const j of jobs) out(`${j.name}\t${j.schedule ?? "-"}${j.webhook ? `\twebhook ${j.webhook}` : ""}\t${j.hosted ? "hosted" : "local only"}\tskill ${j.skill}`);
  });

program
  .command("run <job>")
  .description("run one job now")
  .option("--force", "run even when this job already finished today (never overrides a live lock)")
  .option("--audience <slug>", "audience entry to use instead of the job's")
  .action(async (job: string, opts: { force?: boolean; audience?: string }) => {
    const force = Boolean(opts.force) || process.env["FORCE"] === "1";
    const outcome = await runNamedJob(await config(), job, { force, ...(opts.audience ? { audience: opts.audience } : {}) });
    out(JSON.stringify({ status: outcome.status, run_id: outcome.runId, reason: outcome.reason ?? null, finding: outcome.finding ?? null, usage: outcome.usage }, null, 2));
    process.exitCode = outcome.status === "failed" ? 1 : 0;
  });

program
  .command("carryout")
  .description("carry out decisions answered in Quiver")
  .action(async () => {
    const res = await runCarryoutCycle(await config());
    out(JSON.stringify(res, null, 2));
    process.exitCode = res.status === "failed" ? 1 : 0;
  });

program
  .command("schedule")
  .description("host scheduler config")
  .command("install")
  .description("write the host's scheduler config for every job and carry-out")
  .option("--dry-run", "print what would be written")
  .option("--uninstall", "remove what install wrote")
  .action(async (opts: { dryRun?: boolean; uninstall?: boolean }) => {
    const explicit = program.opts<{ config?: string }>().config;
    const cfg = await loadConfig(explicit);
    const jobs = [...(await loadJobs(jobsDirFor(cfg))).values()];
    out(installSchedule(cfg, jobs, { dryRun: Boolean(opts.dryRun), uninstall: Boolean(opts.uninstall), configFile: findConfigFile(explicit) }));
  });

program
  .command("report")
  .description("agreement between recommendations and answers, lowest-scoring skills, spend")
  .action(async () => {
    const cfg = await config();
    const quiver = await connectQuiver(cfg);
    try {
      out(formatReport(await buildReport(quiver, { logsDir: resolve(cfg.logs.dir) })));
    } finally {
      await quiver.close();
    }
  });

program
  .command("logs <runId>")
  .description("print a run log from the local runs/ folder")
  .option("--follow", "tail a running job")
  .action(async (runId: string, opts: { follow?: boolean }) => {
    const cfg = await config();
    const path = findRunLog(resolve(cfg.logs.dir), runId);
    if (!path) {
      out(`no local log for ${runId} in ${resolve(cfg.logs.dir)}`);
      process.exitCode = 1;
      return;
    }
    if (opts.follow) await followLog(path, out);
    else printLog(path, out);
  });

program
  .command("eval [skill]")
  .description("run a skill's evals from the catalog checkout ARTEMIS_SKILLS_DIR names against the fixture workspace and grade each assertion")
  .option("--all", "every skill that has evals/evals.json")
  .option("--fixtures <dir>", "fixture workspace (default: fixtures/workspace in the agent's checkout; required in a client repo)")
  .action(async (skill: string | undefined, opts: { all?: boolean; fixtures?: string }) => {
    const cfg = await config();
    const fixtureDir = evalFixturesDir(opts.fixtures);
    const dir = process.env["ARTEMIS_SKILLS_DIR"];
    if (!dir) {
      out("set ARTEMIS_SKILLS_DIR to a checkout of the Artemis catalog");
      process.exitCode = 1;
      return;
    }
    const catalog = new Catalog(dir);
    const names = opts.all ? catalog.names("skill").filter((n) => existsSync(join(catalog.paths.skills, n, "evals", "evals.json"))) : skill ? [skill] : [];
    if (names.length === 0) {
      out("name a skill or pass --all");
      process.exitCode = 1;
      return;
    }
    let failed = 0;
    let cost = 0;
    for (const name of names) {
      try {
        const res = await evalSkill(name, { config: cfg, fixtureDir });
        cost += res.costUsd;
        if (!res.passed) failed += 1;
        out(formatEvalResult(res));
      } catch (err) {
        failed += 1;
        out(`FAIL ${name}: ${errorMessage(err)}`);
      }
    }
    out(`${names.length - failed} of ${names.length} skills passed; cost $${cost.toFixed(4)}`);
    process.exitCode = failed > 0 ? 1 : 0;
  });

program
  .command("report-bug")
  .description("show, or send, the bug report prepared for the last failed run (from the local run logs)")
  .option("--dry-run", "print exactly what would be sent; send nothing")
  .option("--run <runId>", "a specific run instead of the last failed one")
  .action(async (opts: { dryRun?: boolean; run?: string }) => {
    const cfg = await config();
    const dir = resolve(cfg.logs.dir);
    const found = lastBugReport(dir, opts.run);
    if (!found) {
      out(`no failed run with a log in ${dir}`);
      process.exitCode = 1;
      return;
    }
    // The preview runs the same redaction, with Quiver's context, and leak scan as the send.
    const quiver = await connectQuiver(cfg).catch(() => undefined);
    try {
      const reporter = new BugReporter({ config: cfg, quiver, print: out });
      const prepared = found.report ? await reporter.prepare(found.report) : undefined;
      out(formatBugPreview(found, cfg, prepared));
      if (opts.dryRun || !found.report) return;
      if (cfg.bugReports.mode === "off") {
        out("bugReports.mode is off; nothing sent.");
        return;
      }
      const res = await sendBugReport(found, reporter);
      out(res.ok ? `Sent: ${res.outcome}${res.resultUrl ? ` ${res.resultUrl}` : ""}` : res.message);
      if (!res.ok) process.exitCode = 1;
    } finally {
      await quiver?.close();
    }
  });

/** An exception that escaped a command is an agent crash: report it, then exit 1. */
function crashed(err: unknown, uncaught: boolean): Promise<void> {
  return handleCliCrash(err, { loadConfig: config, connect: (cfg) => connectQuiver(cfg), uncaught });
}

process.on("uncaughtException", (err) => void crashed(err, true));
process.on("unhandledRejection", (err) => void crashed(err, true));

program.parseAsync(process.argv).catch((err: unknown) => crashed(err, false));
