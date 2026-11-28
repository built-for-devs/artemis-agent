// Posts a summary to the workspace webhook when decisions are created or a job fails.
// Slack-compatible body ({ text }); Slack incoming webhooks and most email bridges accept it.
// https://api.slack.com/messaging/webhooks
import { DEFAULT_TIMEOUT_MS, timedFetch, type FetchLike } from "../connectors/http.ts";
import type { Finding } from "../runner/finding.ts";

export function formatRunNotification(job: string, status: "done" | "failed", finding: Finding): string {
  const lines = [`*${job}* ${status === "failed" ? "failed" : "finished"}: ${finding.headline}`, finding.line];
  if (finding.failed_step) lines.push(`Failed step: ${finding.failed_step}`);
  const decisions = finding.produced.filter((p) => p.kind === "decision").length;
  if (decisions > 0) lines.push(`${decisions} new decision${decisions === 1 ? "" : "s"} waiting in Quiver.`);
  lines.push(`Cost: $${finding.cost_usd.toFixed(2)}`);
  return lines.filter(Boolean).join("\n");
}

/** Returns true when the webhook accepted the post. Never throws: a notification failure never fails a run. */
export async function postWebhook(url: string | undefined, text: string, f: FetchLike = fetch, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<boolean> {
  if (!url) return false;
  try {
    const res = await timedFetch(f, timeoutMs, "notify")(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
    return res.ok;
  } catch {
    return false;
  }
}

/** Notify only when the run created decisions or failed. */
export function shouldNotify(status: "done" | "failed", finding: Finding): boolean {
  return status === "failed" || finding.produced.some((p) => p.kind === "decision");
}
