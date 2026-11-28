// Resend email connector. POST https://api.resend.com/emails with from, to, subject and
// html or text; returns { id }. Supports the Idempotency-Key header (24h, up to 256 chars).
// https://resend.com/docs/api-reference/emails/send-email
import { requestJson, type FetchLike } from "./http.ts";

export interface EmailInput {
  from: string;
  to: string[];
  subject: string;
  html?: string;
  text?: string;
  idempotencyKey: string;
}

export class ResendConnector {
  private readonly key: string;
  private readonly f: FetchLike | undefined;
  private readonly timeoutMs: number | undefined;
  constructor(opts: { key: string; fetch?: FetchLike; timeoutMs?: number }) {
    this.key = opts.key;
    this.f = opts.fetch;
    this.timeoutMs = opts.timeoutMs;
  }

  async send(input: EmailInput): Promise<{ id: string }> {
    const res = await requestJson<{ id: string }>("email", "https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.key}`,
        "Content-Type": "application/json",
        "Idempotency-Key": input.idempotencyKey.slice(0, 256),
      },
      body: JSON.stringify({
        from: input.from,
        to: input.to,
        subject: input.subject,
        ...(input.html ? { html: input.html } : {}),
        ...(input.text ? { text: input.text } : {}),
      }),
      ...(this.f ? { fetch: this.f } : {}),
      ...(this.timeoutMs ? { timeoutMs: this.timeoutMs } : {}),
    });
    return { id: res.body.id };
  }
}
