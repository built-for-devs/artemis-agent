// `artemis report`: per-skill agreement between recommendations and answers, the
// lowest-scoring skills, and spend by job with tokens.
import type { Decision, QuiverClient } from "../quiver/client.ts";
import { formatSpendByJob, spendByJob, type PeriodSpend } from "./spend.ts";

export interface SkillReport {
  skill: string;
  decisions: number;
  answered: number;
  agreed: number;
  agreement: number | null;
  avgScore: number | null;
}

export interface Report {
  skills: SkillReport[];
  lowest: SkillReport[];
  spend: { day: number; month: number };
  /** Today, the last 7 days and this month, by job, with tokens. */
  byJob: PeriodSpend[];
}

function answerChoice(d: Decision): string | null {
  const c = d.answer?.choice;
  if (c === true) return "yes";
  if (c === false) return "no";
  return typeof c === "string" ? c.trim().toLowerCase() : null;
}

export function summarise(decisions: Decision[]): SkillReport[] {
  const by = new Map<string, Decision[]>();
  for (const d of decisions) {
    const skill = (d.created_by ?? "unknown").replace(/^artemis:/, "");
    by.set(skill, [...(by.get(skill) ?? []), d]);
  }
  return [...by.entries()]
    .map(([skill, list]) => {
      const answered = list.filter((d) => d.answer && d.recommend);
      const agreed = answered.filter((d) => answerChoice(d) === String(d.recommend).trim().toLowerCase()).length;
      const scores = list.map((d) => d.score).filter((s): s is number => typeof s === "number");
      return {
        skill,
        decisions: list.length,
        answered: answered.length,
        agreed,
        agreement: answered.length > 0 ? Math.round((agreed / answered.length) * 100) / 100 : null,
        avgScore: scores.length > 0 ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : null,
      };
    })
    .sort((a, b) => a.skill.localeCompare(b.skill));
}

export async function buildReport(quiver: QuiverClient, opts: { logsDir?: string; now?: Date } = {}): Promise<Report> {
  const decisions = [
    ...(await quiver.listDecisions({ status: "done" })),
    ...(await quiver.listDecisions({ status: "answered" })),
    ...(await quiver.listDecisions({ status: "failed" })),
  ];
  const skills = summarise(decisions);
  const lowest = skills.filter((s) => s.avgScore !== null).sort((a, b) => (a.avgScore ?? 0) - (b.avgScore ?? 0)).slice(0, 5);
  const byJob = await spendByJob(quiver, opts);
  const total = (period: string) => byJob.find((p) => p.period === period)?.totalUsd ?? 0;
  return { skills, lowest, spend: { day: total("today"), month: total("month") }, byJob };
}

export function formatReport(r: Report): string {
  const pct = (n: number | null) => (n === null ? "n/a" : `${Math.round(n * 100)}%`);
  const lines = ["Agreement between recommendations and answers:"];
  for (const s of r.skills) lines.push(`  ${s.skill.padEnd(24)} ${String(s.agreed).padStart(3)} of ${String(s.answered).padEnd(3)} ${pct(s.agreement).padStart(5)}  avg score ${s.avgScore ?? "n/a"}`);
  lines.push("Lowest-scoring skills:");
  for (const s of r.lowest) lines.push(`  ${s.skill.padEnd(24)} ${s.avgScore}`);
  lines.push(`Spend: today $${r.spend.day.toFixed(2)}, this month $${r.spend.month.toFixed(2)}`);
  lines.push(...formatSpendByJob(r.byJob));
  return lines.join("\n");
}
