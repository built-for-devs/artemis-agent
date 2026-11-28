// The outbound call layer. Every action that leaves the workspace (social post, pull
// request, email send) goes through execute(), which refuses to run without the id of a
// decision answered yes, and routes through the governance adapter when one is configured.
import { z } from "zod";
import type { ArtemisConfig } from "../config.ts";
import { ConfigError, DecisionRequiredError, GovernanceRefusedError } from "../errors.ts";
import { connectHttp } from "../quiver/transport.ts";
import { GitHubConnector } from "./github.ts";
import { isRefName, isRepoName } from "./repos.ts";
import type { FetchLike } from "./http.ts";
import { LinkedInConnector } from "./linkedin.ts";
import { ResendConnector } from "./resend.ts";
import { XConnector } from "./x.ts";

export const OutboundActionSchema = z.discriminatedUnion("connector", [
  z.object({ connector: z.literal("linkedin"), op: z.literal("post"), text: z.string().min(1).max(3000) }),
  z.object({ connector: z.literal("x"), op: z.literal("post"), text: z.string().min(1).max(25000) }),
  z.object({
    connector: z.literal("email"),
    op: z.literal("send"),
    to: z.array(z.email()).min(1).max(50),
    subject: z.string().min(1),
    html: z.string().optional(),
    text: z.string().optional(),
  }),
  z.object({
    connector: z.literal("github"),
    op: z.literal("pull_request"),
    repo: z.string().refine(isRepoName, "repo must be owner/name without .."),
    base: z.string().refine(isRefName, "base must be a branch name").optional(),
    title: z.string().min(1),
    body: z.string().default(""),
    files: z.array(z.object({ path: z.string().min(1), content: z.string() })).min(1),
  }),
]);

/** Pull request branches are named for the decision, so a retry finds the same branch. */
export const BRANCH_PREFIX = "artemis/decision-";

export function branchFor(decisionId: string): string {
  return `${BRANCH_PREFIX}${decisionId.replace(/[^A-Za-z0-9_-]/g, "-")}`;
}

/** The idempotency key every outbound call for a decision carries. */
export function idempotencyKey(decisionId: string): string {
  return `decision:${decisionId}`;
}
export type OutboundAction = z.infer<typeof OutboundActionSchema>;
export type ConnectorName = OutboundAction["connector"];

export interface OutboundResult {
  id: string;
  url: string;
}

export interface AuditRecord {
  decisionId: string;
  connector: ConnectorName;
  op: string;
  target: string;
  at: string;
}

/** Called before every outbound action; throws GovernanceRefusedError to stop it. */
export type GovernanceCheck = (record: AuditRecord) => Promise<void>;

/**
 * Swytchcode governance: its documented surfaces are a CLI, an MCP server
 * (`swy mcp serve --bind`) and runtime SDKs (https://docs.swytchcode.com/llms.txt), so the
 * agent calls the configured MCP tool with the audit record; an error result is a refusal.
 */
export function swytchcodeGovernance(gov: NonNullable<ArtemisConfig["connectors"]["governance"]>, timeoutMs?: number): GovernanceCheck {
  return async (record) => {
    const conn = await connectHttp(gov.url, gov.token, timeoutMs);
    try {
      const res = await conn.callTool(gov.tool, {
        decision_id: record.decisionId,
        connector: record.connector,
        op: record.op,
        target: record.target,
        at: record.at,
      });
      if (res.isError) throw new GovernanceRefusedError(`governance refused ${record.connector}.${record.op}: ${res.text}`);
    } finally {
      await conn.close();
    }
  };
}

export interface OutboundOptions {
  config: ArtemisConfig;
  fetch?: FetchLike;
  governance?: GovernanceCheck;
  now?: () => Date;
}

export class Outbound {
  private readonly config: ArtemisConfig;
  private readonly f: FetchLike | undefined;
  private readonly governance: GovernanceCheck | undefined;
  private readonly now: () => Date;

  constructor(opts: OutboundOptions) {
    this.config = opts.config;
    this.f = opts.fetch;
    const gov = opts.config.connectors.governance;
    this.governance = opts.governance ?? (gov ? swytchcodeGovernance(gov, opts.config.http.timeoutMs) : undefined);
    this.now = opts.now ?? (() => new Date());
  }

  configured(connector: ConnectorName): boolean {
    const c = this.config.connectors;
    switch (connector) {
      case "linkedin":
        return Boolean(c.linkedin && c.linkedinAuthor);
      case "x":
        return Boolean(c.x);
      case "email":
        return Boolean(c.email && c.emailFrom);
      case "github":
        return Boolean(c.github);
    }
  }

  async execute(action: OutboundAction, opts: { decisionId: string }): Promise<OutboundResult> {
    if (!opts || typeof opts.decisionId !== "string" || opts.decisionId.trim() === "") {
      throw new DecisionRequiredError(`outbound ${action.connector}.${action.op} needs a completed decision id`);
    }
    const parsed = OutboundActionSchema.parse(action);
    if (!this.configured(parsed.connector)) throw new ConfigError(`connector ${parsed.connector} is not configured`);
    await this.governance?.({
      decisionId: opts.decisionId,
      connector: parsed.connector,
      op: parsed.op,
      target: targetOf(parsed),
      at: this.now().toISOString(),
    });
    const c = this.config.connectors;
    const f = { ...(this.f ? { fetch: this.f } : {}), timeoutMs: this.config.http.timeoutMs };
    switch (parsed.connector) {
      case "linkedin":
        return new LinkedInConnector({ token: c.linkedin!, author: c.linkedinAuthor!, version: c.linkedinVersion, ...f }).post(parsed.text);
      case "x":
        return new XConnector({ token: c.x!, ...f }).post(parsed.text);
      case "email": {
        const r = await new ResendConnector({ key: c.email!, ...f }).send({
          from: c.emailFrom!,
          to: parsed.to,
          subject: parsed.subject,
          ...(parsed.html ? { html: parsed.html } : {}),
          ...(parsed.text ? { text: parsed.text } : {}),
          idempotencyKey: idempotencyKey(opts.decisionId),
        });
        return { id: r.id, url: `https://resend.com/emails/${r.id}` };
      }
      case "github": {
        const pr = await new GitHubConnector({ token: c.github!, ...f }).openPullRequest({
          repo: parsed.repo,
          ...(parsed.base ? { base: parsed.base } : {}),
          branch: branchFor(opts.decisionId),
          title: parsed.title,
          body: `${parsed.body}\n\nArtemis decision: ${opts.decisionId}`.trim(),
          files: parsed.files,
        });
        return { id: String(pr.number), url: pr.url };
      }
    }
  }
}

/** Ids and counts only: never the payload (an email body never lands in a log). */
export function targetOf(action: OutboundAction): string {
  switch (action.connector) {
    case "linkedin":
    case "x":
      return `${action.text.length} chars`;
    case "email":
      return `${action.to.length} recipients`;
    case "github":
      return `${action.repo} (${action.files.length} files)`;
  }
}
