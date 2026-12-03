// When Quiver does not serve report_bug: a prefilled GitHub new-issue link for the public repo
// that owns the area. The agent never calls GitHub; the person opens the link and files it.
import type { BugArea, BugReport } from "./contract.ts";

const REPOS: Record<BugArea, string> = {
  quiver: "built-for-devs/quiver",
  artemis: "built-for-devs/artemis",
  "artemis-agent": "built-for-devs/artemis-agent",
  unknown: "built-for-devs/artemis-agent",
};

/** GitHub serves prefilled links up to about 8 KB; the body is cut to stay well under. */
const MAX_URL = 7000;

export function issueRepo(area: BugArea): string {
  return REPOS[area];
}

/** The report as a markdown issue body. */
export function issueBody(report: BugReport): string {
  const lines = [
    `**Area:** ${report.area}`,
    `**Kind:** ${report.kind}`,
    ...(report.tool ? [`**Tool:** ${report.tool}`] : []),
    ...(report.skill ? [`**Skill:** ${report.skill}`] : []),
    ...(report.job ? [`**Job:** ${report.job}`] : []),
    ...(report.versions ? [`**Versions:** ${Object.entries(report.versions).map(([k, v]) => `${k} ${v}`).join(", ")}`] : []),
    `**Fingerprint:** ${report.fingerprint}`,
    "",
    "### Error",
    "",
    "```",
    report.error,
    "```",
    ...(report.details ? ["", "### Details", "", "```", report.details, "```"] : []),
    "",
    "Drafted by artemis-agent; secrets, emails, hosts, home paths and product names were removed.",
  ];
  return lines.join("\n");
}

export function newIssueUrl(report: BugReport): string {
  const base = `https://github.com/${issueRepo(report.area)}/issues/new`;
  let body = issueBody(report);
  const build = (b: string) => `${base}?${new URLSearchParams({ title: report.title, body: b, labels: "bug" }).toString()}`;
  let url = build(body);
  while (url.length > MAX_URL && body.length > 200) {
    body = `${body.slice(0, Math.floor(body.length * 0.8))}\n\n[cut to fit a link; the full report is in the run log]`;
    url = build(body);
  }
  return url;
}
