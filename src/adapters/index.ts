import { emailLimit } from "./email/limits.ts";
import { githubLimit } from "./github/limits.ts";
import { linkedinLimit } from "./linkedin/limits.ts";
import type { ConnectorLimit } from "./types.ts";
import { xLimit } from "./x/limits.ts";

export type { ConnectorLimit } from "./types.ts";

export const LIMITS: Readonly<Record<ConnectorLimit["connector"], ConnectorLimit>> = Object.freeze({
  linkedin: linkedinLimit,
  x: xLimit,
  email: emailLimit,
  github: githubLimit,
});
