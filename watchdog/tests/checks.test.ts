import { test } from "node:test";
import assert from "node:assert/strict";
import type { FetchLike } from "../src/checks.ts";
import {
  CHECK_NAMES,
  evalAuth,
  evalDeep,
  evalMetrics,
  evalWebhook,
  runChecks,
} from "../src/checks.ts";

const PARSED = (value: unknown) => ({ ok: true, value } as const);
const PARSE_FAIL = { ok: false } as const;

test("deep: 200 with ok:true passes", () => {
  assert.deepEqual(evalDeep(200, PARSED({ ok: true })), { outcome: "pass", reason: null });
});

test("deep: 200 with ok:false fails with not_ok", () => {
  assert.deepEqual(evalDeep(200, PARSED({ ok: false })), { outcome: "fail", reason: "not_ok" });
});

test("deep: non-200 fails with the status in the reason", () => {
  assert.deepEqual(evalDeep(503, PARSED({ ok: false })), { outcome: "fail", reason: "http_503" });
  assert.deepEqual(evalDeep(500, PARSE_FAIL), { outcome: "fail", reason: "http_500" });
});

test("deep: unparseable body fails with bad_json, non-object bodies with bad_shape", () => {
  assert.deepEqual(evalDeep(200, PARSE_FAIL), { outcome: "fail", reason: "bad_json" });
  assert.deepEqual(evalDeep(200, PARSED("ok")), { outcome: "fail", reason: "bad_shape" });
  assert.deepEqual(evalDeep(200, PARSED(null)), { outcome: "fail", reason: "bad_shape" });
});

test("auth: 401 passes, 200 is an open door, 503 is a missing secret", () => {
  assert.deepEqual(evalAuth(401), { outcome: "pass", reason: null });
  assert.deepEqual(evalAuth(200), { outcome: "fail", reason: "open_door" });
  assert.deepEqual(evalAuth(503), { outcome: "fail", reason: "secret_missing" });
  assert.deepEqual(evalAuth(500), { outcome: "fail", reason: "http_500" });
});

test("webhook: 401 passes, 503 means the secret is missing, 200 is an open door", () => {
  assert.deepEqual(evalWebhook(401), { outcome: "pass", reason: null });
  assert.deepEqual(evalWebhook(503), { outcome: "fail", reason: "secret_missing" });
  assert.deepEqual(evalWebhook(200), { outcome: "fail", reason: "open_door" });
  assert.deepEqual(evalWebhook(404), { outcome: "fail", reason: "http_404" });
});

test("metrics: 404 is not available, not a failure", () => {
  assert.deepEqual(evalMetrics(404, PARSE_FAIL), { outcome: "unavailable", reason: "not_available" });
});

test("metrics: fails only when errors >= 3 AND rate >= 20%", () => {
  const breach = { "webhook:variables": { count: 10, errors: 4 } };
  assert.deepEqual(evalMetrics(200, PARSED({ last_5_minutes: breach })), {
    outcome: "fail",
    reason: "error_rate:webhook:variables",
  });
});

test("metrics: 2 errors at 100% do not fail (at least 3 errors required)", () => {
  const under = { "mcp:get_parcel": { count: 2, errors: 2 } };
  assert.deepEqual(evalMetrics(200, PARSED({ last_5_minutes: under })), { outcome: "pass", reason: null });
});

test("metrics: 5 errors out of 50 (10%) do not fail (at least 20% required)", () => {
  const sparse = { "mcp:get_parcel": { count: 50, errors: 5 } };
  assert.deepEqual(evalMetrics(200, PARSED({ last_5_minutes: sparse })), { outcome: "pass", reason: null });
});

test("metrics: a breach in the 60-minute window alone does not fail", () => {
  const body = {
    last_5_minutes: { "mcp:get_parcel": { count: 10, errors: 0 } },
    last_60_minutes: { "mcp:get_parcel": { count: 10, errors: 10 } },
  };
  assert.deepEqual(evalMetrics(200, PARSED(body)), { outcome: "pass", reason: null });
});

test("metrics: an empty last_5_minutes window is a pass (a quiet hotline is not down)", () => {
  assert.deepEqual(evalMetrics(200, PARSED({ last_5_minutes: {} })), { outcome: "pass", reason: null });
});

test("metrics: 3 errors + 15 refused of 18 is a breach (self-probes do not dilute)", () => {
  const body = { last_5_minutes: { "webhook:variables": { count: 18, errors: 3, refused: 15, p50: 12, p95: 80 } } };
  assert.deepEqual(evalMetrics(200, PARSED(body)), {
    outcome: "fail",
    reason: "error_rate:webhook:variables",
  });
});

test("metrics: refused is subtracted, so 3 errors of 10 real requests is a breach", () => {
  const body = { last_5_minutes: { "mcp:get_parcel": { count: 30, errors: 3, refused: 20, p50: 12, p95: 80 } } };
  assert.deepEqual(evalMetrics(200, PARSED(body)), {
    outcome: "fail",
    reason: "error_rate:mcp:get_parcel",
  });
});

test("metrics: a zero denominator with at least 3 errors is a breach", () => {
  const body = { last_5_minutes: { "dep:kv": { count: 15, errors: 3, refused: 15 } } };
  assert.deepEqual(evalMetrics(200, PARSED(body)), {
    outcome: "fail",
    reason: "error_rate:dep:kv",
  });
});

test("metrics: a negative denominator with at least 3 errors is a breach", () => {
  const body = { last_5_minutes: { "dep:actor": { count: 10, errors: 4, refused: 15 } } };
  assert.deepEqual(evalMetrics(200, PARSED(body)), {
    outcome: "fail",
    reason: "error_rate:dep:actor",
  });
});

test("metrics: fewer than 3 errors never breaches, even with a zero denominator", () => {
  const body = { last_5_minutes: { "dep:kv": { count: 2, errors: 2, refused: 2 } } };
  assert.deepEqual(evalMetrics(200, PARSED(body)), { outcome: "pass", reason: null });
});

test("metrics: only the exact last_5_minutes key is read, no key guessing", () => {
  const body = { rows: { windows: { 5: { "dep:kv": { count: 4, errors: 3, refused: 0 } } } } };
  assert.deepEqual(evalMetrics(200, PARSED(body)), { outcome: "fail", reason: "no_5m_window" });
  const nullWindow = { last_5_minutes: null };
  assert.deepEqual(evalMetrics(200, PARSED(nullWindow)), { outcome: "fail", reason: "no_5m_window" });
});

test("metrics: 200 without any 5-minute window fails with no_5m_window", () => {
  assert.deepEqual(evalMetrics(200, PARSED({ last_60_minutes: { "dep:kv": { count: 1, errors: 1 } } })), {
    outcome: "fail",
    reason: "no_5m_window",
  });
});

test("metrics: non-200 non-404 is a plain failure", () => {
  assert.deepEqual(evalMetrics(500, PARSE_FAIL), { outcome: "fail", reason: "http_500" });
  assert.deepEqual(evalMetrics(200, PARSE_FAIL), { outcome: "fail", reason: "bad_json" });
});

test("runChecks: hits all four hotline paths with the right methods and no auth headers", async () => {
  const seen: { url: string; method: string; headers: Record<string, string>; body?: string }[] = [];
  const fetchFn: FetchLike = async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body });
    if (url.endsWith("/health/deep")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (url.endsWith("/metrics.json")) return new Response(JSON.stringify({ nope: true }), { status: 404 });
    return new Response(null, { status: 401 });
  };
  let t = 1_000;
  const results = await runChecks({
    target: "https://hotline.test",
    fetchFn,
    now: () => t,
    timeoutMs: 8_000,
  });
  assert.equal(seen.length, 4);
  const byUrl = new Map(seen.map((call) => [call.url, call]));
  assert.deepEqual(
    [...byUrl.keys()].sort(),
    [
      "https://hotline.test/health/deep",
      "https://hotline.test/mcp",
      "https://hotline.test/metrics.json",
      "https://hotline.test/webhook/variables",
    ].sort(),
  );
  assert.equal(byUrl.get("https://hotline.test/health/deep")?.method, "GET");
  assert.equal(byUrl.get("https://hotline.test/mcp")?.method, "POST");
  assert.equal(byUrl.get("https://hotline.test/webhook/variables")?.method, "POST");
  assert.equal(byUrl.get("https://hotline.test/metrics.json")?.method, "GET");
  for (const call of seen) {
    assert.equal("authorization" in call.headers, false);
    assert.equal("telnyx-signature-ed25519" in call.headers, false);
    assert.equal("telnyx-timestamp" in call.headers, false);
  }
  assert.deepEqual(results.map((r) => r.name), [...CHECK_NAMES]);
  for (const result of results) {
    assert.equal(result.outcome === "pass" || result.outcome === "unavailable", true);
    assert.equal(typeof result.latency_ms, "number");
  }
  assert.equal(results.find((r) => r.name === "errors")?.outcome, "unavailable");
});

test("runChecks: the four checks run in parallel, not one after another", async () => {
  let arrived = 0;
  let release: () => void = () => {};
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen = new Set<string>();
  const fetchFn: FetchLike = async (url) => {
    seen.add(url);
    arrived++;
    if (arrived === 4) release();
    await barrier;
    if (url.endsWith("/health/deep")) return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (url.endsWith("/metrics.json")) return new Response(null, { status: 404 });
    return new Response(null, { status: 401 });
  };
  const results = await runChecks({ target: "https://hotline.test", fetchFn, now: () => 0, timeoutMs: 1_000 });
  assert.equal(results.every((r) => r.outcome === "pass" || r.outcome === "unavailable"), true);
  assert.equal(seen.size, 4);
});

test("runChecks: a hanging endpoint fails as timeout within the budget", async () => {
  const fetchFn: FetchLike = async (url) => {
    if (url.endsWith("/health/deep")) {
      return new Promise<Response>(() => {});
    }
    if (url.endsWith("/metrics.json")) return new Response(null, { status: 404 });
    return new Response(null, { status: 401 });
  };
  const results = await runChecks({ target: "https://hotline.test", fetchFn, now: () => 0, timeoutMs: 25 });
  const deep = results.find((r) => r.name === "deep");
  assert.deepEqual([deep?.outcome, deep?.reason, deep?.http_status], ["fail", "timeout", null]);
});

test("runChecks: a throwing fetch fails as network_error", async () => {
  const fetchFn: FetchLike = async (url) => {
    if (url.endsWith("/health/deep")) throw new Error("connection reset by peer");
    if (url.endsWith("/metrics.json")) return new Response(null, { status: 404 });
    return new Response(null, { status: 401 });
  };
  const results = await runChecks({ target: "https://hotline.test", fetchFn, now: () => 0, timeoutMs: 1_000 });
  const deep = results.find((r) => r.name === "deep");
  assert.equal(deep?.outcome, "fail");
  assert.equal(deep?.reason, "network_error");
  assert.match(deep?.error_detail ?? "", /connection reset/);
});
