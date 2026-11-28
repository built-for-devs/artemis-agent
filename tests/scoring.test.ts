import { describe, expect, it } from "vitest";
import { Gateway } from "../src/gateway/index.ts";
import { formatRunNotification, postWebhook, shouldNotify } from "../src/notify/index.ts";
import { pickReviewer, reviewOutput } from "../src/review/index.ts";
import { buildFinding, defaultHeadline, isCountHeadline, notedLine, usualRange } from "../src/runner/finding.ts";
import { computeScore, route, scoreOutput, type ScoreResult } from "../src/scoring/index.ts";
import type { Rubric } from "../src/scoring/rubric.ts";
import { extractJson } from "../src/util/json.ts";
import { factoryFor, judge, makeConfig, ScriptedAdapter, text } from "./helpers.ts";

const rubric: Rubric = {
  outputType: "demo-post",
  audience: "any",
  shipped: false,
  high: 8,
  low: 5,
  dimensions: [
    { name: "Specificity", scored: "", guide: "", mapsTo: "" },
    { name: "Voice", scored: "", guide: "", mapsTo: "" },
  ],
  sureYes: [],
  sureNo: ["Uses a word from wordsToAvoid"],
  shapePrompt: "",
  max: 10,
};

const s = (score: number, autoLow = false): ScoreResult => ({ total: 0, max: 10, score, autoLow, biggestReason: "", dimensions: [], sureYes: [], sureNo: [], shape: "" });

describe("scoring", () => {
  it("score is total / max * 10 and a sure-no hit is an automatic low", () => {
    const ok = computeScore(rubric, { dimensions: [{ name: "Specificity", score: 5, reason: "" }, { name: "voice", score: 3, reason: "flat" }], sure_yes: [], sure_no: [], biggest_reason: "", shape: "" });
    expect(ok.score).toBe(8);
    expect(ok.biggestReason).toBe("Voice: flat");
    const hit = computeScore(rubric, { dimensions: [{ name: "Specificity", score: 5, reason: "" }, { name: "Voice", score: 5, reason: "" }], sure_yes: [], sure_no: [{ line: "Uses a word from wordsToAvoid", hit: true, evidence: "seamless" }], biggest_reason: "", shape: "" });
    expect(hit.autoLow).toBe(true);
    expect(hit.score).toBeLessThan(5);
    expect(hit.biggestReason).toContain("sure no");
  });

  it("routes by high and low, redrafting once, public always decides", () => {
    const t = { high: 8, low: 5 };
    expect(route(s(9), t, { isPublic: false, redrafted: false })).toBe("proceed");
    expect(route(s(9), t, { isPublic: true, redrafted: false })).toBe("decision");
    expect(route(s(6), t, { isPublic: false, redrafted: false })).toBe("decision");
    expect(route(s(3), t, { isPublic: false, redrafted: false })).toBe("redraft");
    expect(route(s(3), t, { isPublic: false, redrafted: true })).toBe("decision");
    expect(route(s(9, true), t, { isPublic: false, redrafted: false })).toBe("redraft");
  });

  it("asks the judge tier and parses fenced JSON", async () => {
    const adapter = new ScriptedAdapter([{ ...judge([4, 4]), text: "```json\n" + judge([4, 4]).text + "\n```" }]);
    const gw = new Gateway({ config: makeConfig(), adapterFactory: factoryFor(adapter) });
    const r = await scoreOutput({ gateway: gw, rubric, output: "x", audience: { who: "devs" } });
    expect(r.score).toBe(8);
    expect(adapter.requests[0]!.model).toBe("claude-haiku-5-5");
  });

  it("extracts JSON from noisy text", () => {
    expect(extractJson('Here: {"a": "b}"} trailing')).toEqual({ a: "b}" });
    expect(extractJson("[1,2]")).toEqual([1, 2]);
    expect(() => extractJson("no json")).toThrow();
    expect(() => extractJson('{"a": 1')).toThrow();
  });
});

describe("review", () => {
  it("uses a second provider when two keys exist", () => {
    const one = makeConfig();
    expect(pickReviewer(one, ["anthropic"])).toEqual({ provider: "anthropic", model: "claude-haiku-5-5", crossProvider: false });
    expect(pickReviewer(one, ["anthropic", "openai"])).toEqual({ provider: "openai", model: "gpt-5", crossProvider: true });
    const set = makeConfig({ models: { keys: { anthropic: "sk-ant-x123456", google: "AIza-x" }, review: { provider: "google", model: "gemini-2.5-flash" } } });
    expect(pickReviewer(set, ["anthropic", "google"])).toEqual({ provider: "google", model: "gemini-2.5-flash", crossProvider: true });
  });

  it("returns numbered findings from a fresh call with only the draft and rubric", async () => {
    const adapter = new ScriptedAdapter([text("Findings:\n1. Too long.\n2) No proof.")]);
    const gw = new Gateway({ config: makeConfig(), adapterFactory: factoryFor(adapter) });
    const r = await reviewOutput({ gateway: gw, config: makeConfig(), rubric, output: "draft" });
    expect(r.findings).toEqual(["Too long.", "No proof."]);
    expect(adapter.requests[0]!.req.messages).toHaveLength(1);
  });
});

describe("finding", () => {
  it("usual range is the middle of the last eight points", () => {
    expect(usualRange([1, 2, 3])).toBeNull();
    expect(usualRange([10, 1, 9, 2, 8, 3, 7, 4, 6])).toEqual({ low: 3, high: 7 });
    const history = [5, 6, 7, 8, 9, 10, 11, 12].map((value, i) => ({ value, captured_at: `2026-11-0${i}` }));
    expect(notedLine({ metric: "m", value: 9 }, history)).toEqual({ metric: "m", value: 9, delta: -3, range: "usual" });
    expect(notedLine({ metric: "m", value: 30 }, history).range).toBe("unusual");
    expect(notedLine({ metric: "m", value: 1 }, [])).toEqual({ metric: "m", value: 1, delta: null, range: "not established" });
  });

  it("headline is a count or a ratio, never prose", () => {
    expect(isCountHeadline("0 unusual moves")).toBe(true);
    expect(isCountHeadline("14 of 20 checks pass")).toBe(true);
    expect(isCountHeadline("Great week")).toBe(false);
    const f = buildFinding({ headline: "Great week", line: " ok ", costUsd: 0.123456, produced: [{ kind: "decision", id: "d" }] });
    expect(f).toEqual({ headline: "1 decision, 0 other outputs", line: "ok", noted: [], produced: [{ kind: "decision", id: "d" }], delivered: [], cost_usd: 0.1235, failed_step: null });
    expect(defaultHeadline([{ metric: "a", value: 1, delta: 1, range: "unusual" }], [])).toBe("1 unusual move");
  });
});

describe("notify", () => {
  it("posts a Slack-compatible body only when there is something to say", async () => {
    const f = buildFinding({ headline: "0 outputs", line: "Failed at agent.", costUsd: 0.5, failedStep: "agent", produced: [{ kind: "decision", id: "d1" }] });
    const body = formatRunNotification("weekly-report", "failed", f);
    expect(body).toContain("*weekly-report* failed: 0 outputs");
    expect(body).toContain("1 new decision waiting");
    expect(shouldNotify("done", buildFinding({ costUsd: 0 }))).toBe(false);
    expect(shouldNotify("failed", buildFinding({ costUsd: 0 }))).toBe(true);
    let sent: unknown;
    expect(await postWebhook("https://hooks.slack.test/x", body, async (_u, init) => ((sent = JSON.parse(String(init?.body))), new Response("ok")))).toBe(true);
    expect(sent).toEqual({ text: body });
    expect(await postWebhook(undefined, body)).toBe(false);
    expect(await postWebhook("https://x.test", body, async () => Promise.reject(new Error("down")))).toBe(false);
  });
});
