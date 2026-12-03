// When Quiver does not serve report_bug: a prefilled GitHub new-issue link for the public repo
// that owns the area. The agent never calls GitHub; the person reads the issue and files it.
import type { BugArea, BugReport } from "./contract.ts";
import { STRIPPED } from "./redact.ts";

const REPOS: Record<BugArea, string> = {
  quiver: "built-for-devs/quiver",
  artemis: "built-for-devs/artemis",
  "artemis-agent": "built-for-devs/artemis-agent",
  unknown: "built-for-devs/artemis-agent",
};

/** GitHub serves prefilled links up to about 8 KB; the body is cut to stay well under. */
const MAX_URL = 7000;
const CUT = "[cut to fit a link; the full report is in the run log]";

export function issueRepo(area: BugArea): string {
  return REPOS[area];
}

function fenced(text: string, max: number): string[] {
  const body = text.length <= max ? text : `${text.slice(0, Math.max(0, max))}\n${CUT}`;
  // A fence inside the text would end the block early.
  return ["```", body.replace(/```/g, "'''"), "```"];
}

export interface IssueOptions {
  /** False when Quiver's context was unusable, so its names were not stripped. */
  namesStripped?: boolean;
}

/** The report as a markdown issue body. Error and details are cut to the given lengths, inside closed fences. */
export function issueBody(report: BugReport, limits: { error?: number; details?: number } = {}, opts: IssueOptions = {}): string {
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
    ...fenced(report.error, limits.error ?? Number.POSITIVE_INFINITY),
    ...(report.details ? ["", "### Details", "", ...fenced(report.details, limits.details ?? Number.POSITIVE_INFINITY)] : []),
    "",
    `Drafted by artemis-agent. ${STRIPPED}`,
    ...(opts.namesStripped === false ? ["", "**Names from Quiver's context were not stripped:** the context was not available when this was drafted. Product, company, customer and competitor names may remain."] : []),
    "",
    "Review it before you file it.",
  ];
  return lines.join("\n");
}

export function newIssueUrl(report: BugReport, opts: IssueOptions = {}): string {
  const base = `https://github.com/${issueRepo(report.area)}/issues/new`;
  const build = (body: string) => `${base}?${new URLSearchParams({ title: report.title, body, labels: "bug" }).toString()}`;
  let limits = { error: report.error.length, details: report.details?.length ?? 0 };
  let url = build(issueBody(report, limits, opts));
  // Cut the details first, then the error, until the link fits.
  while (url.length > MAX_URL && (limits.details > 0 || limits.error > 200)) {
    limits = limits.details > 0 ? { ...limits, details: Math.floor(limits.details * 0.6) } : { ...limits, error: Math.floor(limits.error * 0.7) };
    url = build(issueBody(report, limits, opts));
  }
  return url;
}
