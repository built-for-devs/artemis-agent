// LinkedIn Posts API connector (text post as a member or organization).
// POST https://api.linkedin.com/rest/posts with headers Linkedin-Version: YYYYMM and
// X-Restli-Protocol-Version: 2.0.0; 201 Created, post id in the x-restli-id header.
// https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api
import { requestJson, type FetchLike } from "./http.ts";

export class LinkedInConnector {
  private readonly token: string;
  private readonly author: string;
  private readonly version: string;
  private readonly f: FetchLike | undefined;
  private readonly timeoutMs: number | undefined;
  constructor(opts: { token: string; author: string; version: string; fetch?: FetchLike; timeoutMs?: number }) {
    this.timeoutMs = opts.timeoutMs;
    this.token = opts.token;
    this.author = opts.author;
    this.version = opts.version;
    this.f = opts.fetch;
  }

  async post(commentary: string): Promise<{ id: string; url: string }> {
    const res = await requestJson("linkedin", "https://api.linkedin.com/rest/posts", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Linkedin-Version": this.version,
        "X-Restli-Protocol-Version": "2.0.0",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        author: this.author,
        commentary,
        visibility: "PUBLIC",
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
      }),
      ...(this.f ? { fetch: this.f } : {}),
      ...(this.timeoutMs ? { timeoutMs: this.timeoutMs } : {}),
    });
    const id = res.headers.get("x-restli-id") ?? "";
    return { id, url: `https://www.linkedin.com/feed/update/${id}/` };
  }
}
