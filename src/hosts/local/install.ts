// Local host: launchd plists on macOS (~/Library/LaunchAgents), a crontab block elsewhere.
// Each entry runs the CLI through a login shell so the operator's profile supplies the
// secrets; no secret is written into a plist or the crontab. In the agent's checkout the entry
// runs `node dist/src/cli.js`; in a client repo it runs the installed package's CLI (the file
// the `artemis` bin links to) by absolute path, wherever npm placed the package.
import { join, resolve } from "node:path";
import type { ArtemisConfig } from "../../config.ts";
import type { JobDefinition } from "../../job.ts";
import { shiftSchedule, toCron } from "../../triggers/schedule.ts";
import { emptyPlan, scheduledEntries, type InstallPlan, type ScheduledEntry } from "../plan.ts";

export const LABEL_PREFIX = "dev.artemis.";
export const CRON_BEGIN = "# >>> artemis-agent (managed by artemis schedule install)";
export const CRON_END = "# <<< artemis-agent";

export interface LocalEnv {
  home: string;
  cwd: string;
  uid: number;
  shell: string;
  machineTz: string;
  now: Date;
  /** Current crontab contents (crontab -l), for the cron path. */
  currentCrontab?: string;
  /** In a client repo: the installed package's CLI, absolute. Unset in the agent's checkout. */
  cli?: string;
}

/** What each entry executes: the checkout's built CLI, or the installed package's. */
export function cliCommand(env: Pick<LocalEnv, "cli">): string {
  return env.cli ? `node ${shellQuote(env.cli)}` : "node dist/src/cli.js";
}

/** runs/ under the working directory (logs.dir may also be absolute). */
export function runsDir(config: ArtemisConfig, env: LocalEnv): string {
  return resolve(env.cwd, config.logs.dir);
}

/** cron turns an unescaped % into a newline: https://man7.org/linux/man-pages/man5/crontab.5.html */
export function cronEscape(s: string): string {
  return s.replace(/%/g, "\\%");
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function commandLine(env: LocalEnv, entry: ScheduledEntry): string {
  return `cd ${shellQuote(env.cwd)} && exec ${cliCommand(env)} ${entry.args.map(shellQuote).join(" ")}`;
}

export function plistFor(config: ArtemisConfig, env: LocalEnv, entry: ScheduledEntry): string {
  const s = shiftSchedule(entry.schedule, config.timezone, env.machineTz, env.now);
  let when: string;
  if (s.kind === "interval") {
    when = `  <key>StartInterval</key>\n  <integer>${s.minutes * 60}</integer>`;
  } else {
    const fields = [
      ...(s.kind === "weekly" ? [`    <key>Weekday</key>\n    <integer>${s.weekday}</integer>`] : []),
      `    <key>Hour</key>\n    <integer>${s.hour}</integer>`,
      `    <key>Minute</key>\n    <integer>${s.minute}</integer>`,
    ];
    when = `  <key>StartCalendarInterval</key>\n  <dict>\n${fields.join("\n")}\n  </dict>`;
  }
  const logDir = join(runsDir(config, env), "launchd");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL_PREFIX}${entry.name}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(env.shell)}</string>
    <string>-lc</string>
    <string>${xml(commandLine(env, entry))}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(env.cwd)}</string>
${when}
  <key>StandardOutPath</key>
  <string>${xml(join(logDir, `${entry.name}.out.log`))}</string>
  <key>StandardErrorPath</key>
  <string>${xml(join(logDir, `${entry.name}.err.log`))}</string>
</dict>
</plist>
`;
}

export function launchdPlan(config: ArtemisConfig, jobs: Iterable<JobDefinition>, env: LocalEnv, uninstall: boolean): InstallPlan {
  const plan = emptyPlan();
  const domain = `gui/${env.uid}`;
  for (const entry of scheduledEntries(config, jobs)) {
    const path = join(env.home, "Library", "LaunchAgents", `${LABEL_PREFIX}${entry.name}.plist`);
    plan.commands.push({ cmd: "launchctl", args: ["bootout", `${domain}/${LABEL_PREFIX}${entry.name}`], optional: true });
    if (uninstall) {
      plan.removes.push(path);
      continue;
    }
    plan.writes.push({ path, content: plistFor(config, env, entry) });
  }
  if (!uninstall) {
    // launchd does not create the StandardOutPath directory; a missing one fails every run.
    plan.mkdirs.push(runsDir(config, env), join(runsDir(config, env), "launchd"));
    for (const w of plan.writes) plan.commands.push({ cmd: "launchctl", args: ["bootstrap", domain, w.path] });
    if (config.timezone !== env.machineTz) {
      plan.notes.push(`times converted from ${config.timezone} to this machine's ${env.machineTz}; re-run install when daylight saving changes either offset`);
    }
  }
  return plan;
}

export function cronLines(config: ArtemisConfig, jobs: Iterable<JobDefinition>, env: LocalEnv): string[] {
  const lines = [CRON_BEGIN, `CRON_TZ=${config.timezone}`];
  for (const entry of scheduledEntries(config, jobs)) {
    const line = `${env.shell} -lc ${shellQuote(commandLine(env, entry))} >> ${shellQuote(join(runsDir(config, env), "cron.log"))} 2>&1`;
    lines.push(`${toCron(entry.schedule)} ${cronEscape(line)}`);
  }
  lines.push(CRON_END);
  return lines;
}

/** Replaces the managed block in a crontab, keeping every other line. */
export function mergeCrontab(current: string, block: string[] | null): string {
  const lines = current.split("\n");
  const out: string[] = [];
  let inside = false;
  for (const line of lines) {
    if (line === CRON_BEGIN) {
      inside = true;
      continue;
    }
    if (line === CRON_END) {
      inside = false;
      continue;
    }
    if (!inside) out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === "") out.pop();
  if (block) out.push(...block);
  return out.join("\n") + "\n";
}

export function cronPlan(config: ArtemisConfig, jobs: Iterable<JobDefinition>, env: LocalEnv, uninstall: boolean): InstallPlan {
  const plan = emptyPlan();
  const next = mergeCrontab(env.currentCrontab ?? "", uninstall ? null : cronLines(config, jobs, env));
  if (!uninstall) plan.mkdirs.push(runsDir(config, env));
  plan.commands.push({ cmd: "crontab", args: ["-"], input: next });
  plan.notes.push("CRON_TZ is honoured by cronie and Vixie cron; on a cron without it, set the machine timezone to the config's");
  return plan;
}

/** Runs `crontab -l`; throws with the process's stderr on failure. */
export type CrontabList = () => string;

/**
 * The current crontab. Only "no crontab for <user>" means empty; any other failure aborts
 * the install, because writing `crontab -` would replace a crontab that could not be read.
 */
export function readCrontab(list: CrontabList): string {
  try {
    return list();
  } catch (err) {
    const e = err as { stderr?: unknown; message?: string };
    const stderr = typeof e.stderr === "string" ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : "";
    if (/no crontab for/i.test(stderr)) return "";
    throw new Error(`crontab -l failed (${(stderr || e.message || "unknown error").trim()}); nothing was written`);
  }
}
