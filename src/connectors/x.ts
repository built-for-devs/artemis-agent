// X API v2 create post. POST https://api.x.com/2/tweets with an OAuth 2.0 user-context
// bearer token (scopes tweet.read, tweet.write, users.read), body { text }; 201 with data.id.
// https://docs.x.com/x-api/posts/create-post
import { requestJson, type FetchLike } from "./http.ts";

export class XConnector {
  private readonly token: string;
  private readonly f: FetchLike | undefined;
  private readonly timeoutMs: number | undefined;
  constructor(opts: { token: string; fetch?: FetchLike; timeoutMs?: number }) {
    this.token = opts.token;
    this.f = opts.fetch;
    this.timeoutMs = opts.timeoutMs;
  }

  async post(text: string): Promise<{ id: string; url: string }> {
    const res = await requestJson<{ data: { id: string } }>("x", "https://api.x.com/2/tweets", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
      ...(this.f ? { fetch: this.f } : {}),
      ...(this.timeoutMs ? { timeoutMs: this.timeoutMs } : {}),
    });
    const id = res.body.data.id;
    return { id, url: `https://x.com/i/web/status/${id}` };
  }
}
