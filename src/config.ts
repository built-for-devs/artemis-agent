// Agent configuration: zod-validated, loaded from artemis.config.ts (or the built
// dist/artemis.config.js on hosted runtimes). In a client repo that installs the agent as a
// package, only the client's own config file is used. Secrets come from the host's
// environment through env(); nothing secret is committed.
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { relevantUnsetEnv } from "./config-env.ts";
import { ConfigError } from "./errors.ts";
import { isCompiled, packageRoot, runningAsDependency } from "./paths.ts";
import { isPublicSuffix } from "./public-suffixes.ts";
import { assertCanImport, quietTypeStrippingWarning } from "./typescript.ts";

const missingEnv = new Set<string>();

/** Reads an environment variable. Unset variables are remembered so validation can name them. */
export function env(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined || value === "") {
    missingEnv.add(name);
    return undefined;
  }
  return value;
}

export const PROVIDERS = ["anthropic", "openai", "google", "openrouter"] as const;
export const ProviderSchema = z.enum(PROVIDERS);
export type Provider = z.infer<typeof ProviderSchema>;

const PriceSchema = z.object({
  inputPerMTok: z.number().nonnegative(),
  outputPerMTok: z.number().nonnegative(),
  cacheReadPerMTok: z.number().nonnegative().optional(),
  cacheWritePerMTok: z.number().nonnegative().optional(),
});

const isTimeZone = (tz: string): boolean => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const ModelsSchema = z
  .object({
    provider: ProviderSchema.default("anthropic"),
    design: z.string().min(1).default("claude-opus-5-5"),
    draft: z.string().min(1).default("claude-sonnet-5-5"),
    judge: z.string().min(1).default("claude-haiku-5-5"),
    keys: z
      .object({
        anthropic: z.string().min(1).optional(),
        openai: z.string().min(1).optional(),
        google: z.string().min(1).optional(),
        openrouter: z.string().min(1).optional(),
      })
      .prefault({}),
    review: z.object({ provider: ProviderSchema, model: z.string().min(1) }).optional(),
    prices: z.record(z.string(), PriceSchema).default({}),
    /** Highest output token limit to send a model, by model name (lowers the 20,000 default cap). */
    maxOutput: z.record(z.string(), z.number().int().positive()).default({}),
    spend: z
      .object({
        perJobUsd: z.number().positive().default(2),
        perDayUsd: z.number().positive().default(20),
      })
      .prefault({}),
  })
  .refine((m) => Boolean(m.keys[m.provider]), {
    message: "models.keys must hold a key for models.provider",
    path: ["keys"],
  })
  .refine((m) => m.spend.perJobUsd <= m.spend.perDayUsd, {
    message: "models.spend.perJobUsd must not exceed perDayUsd",
    path: ["spend"],
  });

const RepoSchema = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "repos are owner/name")
  .refine((r) => !r.includes(".."), "repos must not contain ..");

/** A bare domain such as acme.dev or docs.acme.dev; a URL or a trailing dot is trimmed to its host first. */
const SiteSchema = z.preprocess(
  (v) => (typeof v === "string" ? v.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "") : v),
  z
    .string()
    .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "sites are domains such as acme.dev")
    .refine((d) => !isPublicSuffix(d), {
      message: "this is a shared host or a public suffix (such as vercel.app or co.uk), so anyone can have a site under it; use your own domain, such as acme.vercel.app or acme.co.uk",
    }),
);

const GovernanceSchema = z.object({
  kind: z.literal("swytchcode"),
  url: z.url(),
  token: z.string().min(1),
  tool: z.string().min(1),
});

/** The shortest carry-out interval whose lock is gone before the next cycle. */
export const MIN_CARRYOUT_MINUTES = 11;

function isHttpsOrigin(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === "https:" && (u.pathname === "/" || u.pathname === "") && !u.search && !u.hash && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Warned once per process, however often the config is parsed. */
let clampWarned = false;

export const ConfigSchema = z.object({
  quiver: z.object({ url: z.url(), key: z.string().min(1) }),
  models: ModelsSchema,
  host: z.enum(["local", "vercel", "netlify", "railway"]).default("local"),
  /** Folder of job files, relative to the working directory. ARTEMIS_JOBS_DIR overrides it. */
  jobsDir: z.string().min(1).optional(),
  scoring: z
    .object({ high: z.number().min(0).max(10).default(8), low: z.number().min(0).max(10).default(5) })
    .prefault({})
    .refine((s) => s.low < s.high, { message: "scoring.low must be below scoring.high" }),
  carryout: z
    .object({ everyMinutes: z.number().int().min(1).max(1440).default(30) })
    .prefault({})
    // A cycle holds its lock for its timeout (at least 5 minutes) plus Quiver's 5-minute grace,
    // so a shorter interval would start each cycle while the last one's lock is still held.
    // Shorter values are raised to the minimum, not refused, so existing configs still load.
    .transform((c) => (c.everyMinutes >= MIN_CARRYOUT_MINUTES ? { everyMinutes: c.everyMinutes, clampedFrom: undefined as number | undefined } : { everyMinutes: MIN_CARRYOUT_MINUTES, clampedFrom: c.everyMinutes as number | undefined })),
  watch: z
    .object({
      repos: z.array(RepoSchema).default([]),
      /** Site repos the agent may open pull requests against, besides the watched repos. */
      siteRepos: z.array(RepoSchema).default([]),
      branch: z.string().min(1).default("main"),
      deployHookSecret: z.string().min(16, "deployHookSecret must be at least 16 characters").optional(),
    })
    .prefault({}),
  /**
   * Product repos (owner/name) the model may read with the repo.read tools; needs connectors.github.
   * sites: the client's own domains. A run with repo.read may fetch_page only these (and their subdomains).
   */
  product: z
    .object({
      repos: z.array(RepoSchema).default([]),
      sites: z.array(SiteSchema).default([]),
    })
    .prefault({}),
  connectors: z
    .object({
      github: z.string().min(1).optional(),
      linkedin: z.string().min(1).optional(),
      linkedinAuthor: z.string().regex(/^urn:li:(person|organization):\S+$/).optional(),
      linkedinVersion: z.string().regex(/^\d{6}$/).default("202611"),
      x: z.string().min(1).optional(),
      email: z.string().min(1).optional(),
      emailFrom: z.string().min(3).optional(),
      /** Named recipient lists the agent may email, besides addresses already in Quiver context or integrations. */
      emailLists: z.record(z.string(), z.array(z.email())).default({}),
      governance: GovernanceSchema.optional(),
    })
    .prefault({}),
  treg: z.object({ token: z.string().min(1).optional(), org: z.string().min(1).optional() }).prefault({}),
  notify: z.object({ webhook: z.url().optional() }).prefault({}),
  /** Every outbound HTTP call (connectors, Treg, notify, Quiver) gives up after this long. */
  http: z.object({ timeoutMs: z.number().int().min(10).max(600_000).default(30_000) }).prefault({}),
  logs: z
    .object({
      dir: z.string().min(1).default("runs"),
      retentionDays: z.number().int().positive().default(30),
      /** Log prompts and model output. Off by default: logs carry sizes, hashes and ids. */
      content: z.boolean().default(false),
    })
    .prefault({}),
  /** Product bugs the agent hits: ask (a decision first), auto (filed directly) or off. */
  bugReports: z
    .object({
      mode: z.enum(["ask", "auto", "off"]).default("ask"),
      maxPerDay: z.number().int().min(0).max(100).default(10),
    })
    .prefault({}),
  /** Enterprise gets Pro's limits here: Enterprise allows at least Pro's cron frequency and function length. */
  vercel: z
    .object({
      plan: z.enum(["hobby", "pro", "enterprise"]).default("hobby"),
      /** The production origin carry-out dispatches retries to when VERCEL_PROJECT_PRODUCTION_URL isn't set. */
      url: z
        .url()
        .refine(isHttpsOrigin, "vercel.url must be an https origin, such as https://my-agent.vercel.app (no path or query)")
        .transform((u) => new URL(u).origin)
        .optional(),
    })
    .prefault({}),
  timezone: z.string().refine(isTimeZone, "timezone must be an IANA zone such as Europe/Dublin").default("UTC"),
});

export type ArtemisConfig = z.output<typeof ConfigSchema>;
export type ArtemisConfigInput = z.input<typeof ConfigSchema>;

/** Identity helper that gives artemis.config.ts its types. */
export function defineConfig(config: ArtemisConfigInput): ArtemisConfigInput {
  return config;
}

export function parseConfig(raw: unknown): ArtemisConfig {
  const result = ConfigSchema.safeParse(raw);
  if (result.success) {
    const from = result.data.carryout.clampedFrom;
    if (from !== undefined && !clampWarned) {
      clampWarned = true;
      process.stderr.write(`artemis: carryout.everyMinutes ${from} is below ${MIN_CARRYOUT_MINUTES}; using ${MIN_CARRYOUT_MINUTES}, so a cycle's lock is gone before the next one starts. Set it to ${MIN_CARRYOUT_MINUTES} or more.\n`);
    }
    return result.data;
  }
  const issues = result.error.issues;
  const lines = issues.map((i) => `- ${i.path.join(".") || "(root)"}: ${i.message}`);
  // Only the unset variables that feed a failing path: optional ones left unset are not the problem.
  const unset = relevantUnsetEnv(missingEnv, issues.map((i) => i.path));
  if (unset.length > 0) lines.push(`Unset environment variables for these settings: ${unset.join(", ")}`);
  throw new ConfigError(`artemis config is invalid:\n${lines.join("\n")}`);
}

/**
 * Candidate config files, in the order they are tried. A built copy (dist/artemis.config.js)
 * is preferred over the TypeScript file when it is at least as new, so Node versions without
 * type stripping run the compiled config. Hosted deploys that do not commit artemis.config.ts
 * fall back to artemis.config.example.ts, which reads everything from the environment.
 *
 * In a client repo (the agent installed as a package) only the client's files are tried:
 * --config, ARTEMIS_CONFIG, then artemis.config.ts and artemis.config.js in the working
 * directory. The package's own example config is never used there.
 */
export function configCandidates(explicit?: string, opts: { cwd?: string; root?: string } = {}): string[] {
  const cwd = opts.cwd ?? process.cwd();
  const root = opts.root ?? packageRoot();
  const list: string[] = [];
  if (explicit) list.push(resolve(cwd, explicit));
  if (process.env["ARTEMIS_CONFIG"]) list.push(resolve(cwd, process.env["ARTEMIS_CONFIG"]));
  const ts = resolve(cwd, "artemis.config.ts");
  if (runningAsDependency(root)) {
    list.push(ts, resolve(cwd, "artemis.config.js"));
    return [...new Set(list)];
  }
  const built = resolve(root, "dist", "artemis.config.js");
  if (existsSync(built) && existsSync(ts) && statSync(built).mtimeMs >= statSync(ts).mtimeMs) list.push(built);
  list.push(ts, resolve(root, "artemis.config.ts"), built);
  list.push(resolve(root, "dist", "artemis.config.example.js"), resolve(root, "artemis.config.example.ts"));
  return [...new Set(list)];
}

/** The config file loadConfig reads: the first candidate that exists. */
export function findConfigFile(explicit?: string): string {
  const file = configCandidates(explicit).find((p) => existsSync(p));
  if (!file) {
    const hint = runningAsDependency()
      ? `Create artemis.config.ts in ${process.cwd()}, or pass --config or ARTEMIS_CONFIG.`
      : "Copy artemis.config.example.ts to artemis.config.ts and fill it in.";
    throw new ConfigError(`No artemis.config.ts found. ${hint}`);
  }
  return file;
}

export async function loadConfig(explicit?: string): Promise<ArtemisConfig> {
  const file = findConfigFile(explicit);
  assertCanImport(file, { compiled: isCompiled() });
  quietTypeStrippingWarning(file);
  const mod = (await import(pathToFileURL(file).href)) as { default?: unknown };
  if (!mod.default) throw new ConfigError(`${file} has no default export`);
  return parseConfig(mod.default);
}

/** Every secret value in the config, for the log redactor. */
export function secretsOf(config: ArtemisConfig): string[] {
  const values = [
    config.quiver.key,
    ...Object.values(config.models.keys),
    config.connectors.github,
    config.connectors.linkedin,
    config.connectors.x,
    config.connectors.email,
    config.connectors.governance?.token,
    config.treg.token,
    config.watch.deployHookSecret,
  ];
  return values.filter((v): v is string => typeof v === "string" && v.length >= 6);
}
