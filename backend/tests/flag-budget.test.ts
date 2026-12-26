// Spec 19: the flag time limit was below KV's real latency. One test per
// behaviour, each written to fail against the pre-change code (budgets
// 700/1200 ms, no stale window on the webhook path) and pass after it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { handleVariablesWebhook } from "../src/webhook.ts";
import type { WebhookCallbackConfig } from "../src/webhook.ts";
import { WEBHOOK_BUDGET_MS } from "../src/webhook.ts";
import { FLAGS_BUDGET_MS, FLAGS_STALE_MAX_MS, FlagsService } from "../src/flags.ts";
import { captureLogs, makeFakeDeps, makeTestSigner } from "./fakes.ts";

const signer = makeTestSigner();

function webhookBody(phone: string): string {
  return JSON.stringify({
    data: {
      event_type: "dynamic_variables_resolved",
      payload: {
        telnyx_conversation_channel: "phone",
        telnyx_end_user_target: phone,
        call_control_id: "37a7ac71-fc73-4c35-b03b-2b2f3b1a4e55",
      },
    },
  });
}

function signedHeaders(rawBody: string, at = Date.now()): {
  timestampHeader: string;
  signatureHeader: string;
} {
  const ts = Math.floor(at / 1000);
  return {
    timestampHeader: String(ts),
    signatureHeader: signer.sign(ts, rawBody),
  };
}

function varsOf(outcome: { body: unknown }): Record<string, string> {
  const body = outcome.body as { dynamic_variables: Record<string, string> };
  assert.ok("dynamic_variables" in body, "response must nest dynamic_variables");
  return body.dynamic_variables;
}

function flagsJson(reschedule: boolean): string {
  return JSON.stringify({ reschedule_enabled: reschedule });
}

// ---- 1. the budgets sit above KV's real latency -----------------------------

test("1. FLAGS_BUDGET_MS is 2 s, the webhook budget 2.4 s, the stale window 10 min", () => {
  assert.equal(FLAGS_BUDGET_MS, 2_000);
  assert.equal(WEBHOOK_BUDGET_MS, 2_400);
  assert.equal(FLAGS_STALE_MAX_MS, 600_000);
});

test("1b. a KV read at real latency is served, not degraded into defaults", async () => {
  const capture = captureLogs();
  // Measured cold-cache KV reads: 644, 685, 705, 711 ms (and ~1 s earlier),
  // i.e. past the old 700 ms race but well inside the new one.
  const deps = makeFakeDeps({
    kvReadMs: 750,
    flagsRead: () => flagsJson(false),
    backgroundFlags: false,
  });
  const rawBody = webhookBody("+65 8123 4567");
  const outcome = await handleVariablesWebhook(
    rawBody,
    signedHeaders(rawBody),
    {
      requestId: "req-flag-budget",
      deps,
      publicKey: signer.publicKeyBase64,
      // No budgetMs: the production default (WEBHOOK_BUDGET_MS) applies.
    },
  );
  assert.equal(outcome.status, 200);
  const vars = varsOf(outcome);
  assert.equal(vars.reschedule_enabled, "no"); // KV's value, not the defaults
  assert.equal(vars.escalation_enabled, "yes");
  const line = capture.lines.find((l) => l["event"] === "webhook");
  assert.ok(line !== undefined);
  assert.equal(line["degraded"], false); // no false alarm any more
  assert.ok((line["kv_ms"] as number) >= 700, "the KV read must really have been awaited");
  assert.ok((line["duration_ms"] as number) < WEBHOOK_BUDGET_MS);
  capture.restore();
});

test("1c. FlagsService.get's default budget covers a 750 ms cold read", async () => {
  const service = new FlagsService({
    read: () =>
      new Promise((resolve) => setTimeout(() => resolve(flagsJson(false)), 750)),
    now: () => 1_000_000,
    background: false,
  });
  const result = await service.get(); // default budget, like the webhook path
  assert.equal(result.source, "kv"); // past 700 ms, inside 2 s
  assert.equal(result.degraded, null);
  assert.equal(result.stale_ms, null);
  assert.equal(result.flags.reschedule_enabled, false);
});

// ---- 2. the wait is never repeated: 60 s-10 min old cache serves stale ------

test("2a. a 61 s old cache answers immediately, un-degraded, with stale_ms", async () => {
  let clock = 1_000_000;
  let raw = flagsJson(false);
  const service = new FlagsService({
    read: () => Promise.resolve(raw),
    now: () => clock,
    background: true, // production wiring: the refresh must fire
  });
  const cold = await service.get();
  assert.deepEqual([cold.source, cold.degraded, cold.stale_ms], ["kv", null, null]);

  raw = flagsJson(true); // KV now says the opposite
  clock += 61_000; // cache age 61 s: older than 60 s, younger than 10 min
  const stale = await service.get();
  assert.deepEqual(
    [stale.source, stale.degraded, stale.stale_ms],
    ["cache", null, 61_000],
  );
  assert.equal(stale.flags.reschedule_enabled, false); // the cached value, not KV's

  // The background refresh landed KV's new value, so the next call is fresh.
  await new Promise((resolve) => setTimeout(resolve, 0));
  const refreshed = await service.get();
  assert.deepEqual(
    [refreshed.source, refreshed.degraded, refreshed.stale_ms],
    ["cache", null, null],
  );
  assert.equal(refreshed.flags.reschedule_enabled, true);
});

test("2b. serving the stale cache does not wait for a slow KV read", async () => {
  let clock = 1_000_000;
  let readMs = 0;
  const service = new FlagsService({
    read: () =>
      new Promise((resolve) => setTimeout(() => resolve(flagsJson(false)), readMs)),
    now: () => clock,
    background: false,
  });
  const cold = await service.get(); // fast read primes the cache
  assert.equal(cold.source, "kv");

  readMs = 750; // the read this call must not pay for
  clock += 90_000; // age 90 s: inside the stale window
  const startedAt = Date.now();
  const stale = await service.get();
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 250, `a stale cache must answer immediately, took ${elapsed}ms`);
  assert.deepEqual(
    [stale.source, stale.degraded, stale.stale_ms],
    ["cache", null, 90_000],
  );
});

test("2c. a cache 10 min old or older waits for KV instead of serving it", async () => {
  let clock = 1_000_000;
  let raw = flagsJson(false);
  const service = new FlagsService({
    read: () => Promise.resolve(raw),
    now: () => clock,
    background: false,
  });
  const cold = await service.get();
  assert.equal(cold.source, "kv");

  raw = flagsJson(true); // KV changed; the cache does not know
  clock += FLAGS_STALE_MAX_MS; // exactly 10 min: past the stale window
  const result = await service.get();
  assert.equal(result.source, "kv"); // waited for KV...
  assert.equal(result.flags.reschedule_enabled, true); // ...and served its value
  assert.equal(result.degraded, null);
  assert.equal(result.stale_ms, null);
});

test("2d. getRequired keeps the 60 s freshness rule, so the kill switch bites in 60 s", async () => {
  let clock = 1_000_000;
  let raw = flagsJson(true);
  const service = new FlagsService({
    read: () => Promise.resolve(raw),
    now: () => clock,
    background: false,
  });
  const warm = await service.getRequired(); // primes the cache
  assert.deepEqual(
    [warm!.source, warm!.flags.reschedule_enabled],
    ["kv", true],
  );

  raw = flagsJson(false); // the feature is switched off in KV
  clock += 61_000; // inside the webhook path's stale window, not the tool path's
  const required = await service.getRequired();
  assert.notEqual(required, null);
  assert.equal(required!.source, "kv"); // the tool path went to KV anyway
  assert.equal(required!.flags.reschedule_enabled, false); // and enforces OFF
  assert.equal(required!.stale_ms, null);
});

test("2e. webhook: a 61 s old flag cache is served instantly, not degraded", async () => {
  const capture = captureLogs();
  let clock = Date.now();
  let raw = flagsJson(false);
  const deps = makeFakeDeps({
    now: () => clock,
    flagsRead: () => raw,
    kvReadMs: 750, // KV would take 750 ms — the stale answer must not pay it
    backgroundFlags: false,
  });
  const rawBody = webhookBody("+65 8123 4567");

  // First call, cache cold: waits (750 ms is inside the 2 s race), serves KV.
  const first = await handleVariablesWebhook(
    rawBody,
    signedHeaders(rawBody, clock),
    { requestId: "req-flag-stale-1", deps, publicKey: signer.publicKeyBase64 },
  );
  assert.equal(varsOf(first).reschedule_enabled, "no");

  // Second call 61 s later: KV now says the opposite, but the cache is only
  // 61 s old: served immediately with the cached value, no degradation.
  raw = flagsJson(true);
  clock += 61_000;
  const startedAt = Date.now();
  const second = await handleVariablesWebhook(
    rawBody,
    signedHeaders(rawBody, clock),
    { requestId: "req-flag-stale-2", deps, publicKey: signer.publicKeyBase64 },
  );
  const elapsed = Date.now() - startedAt;
  const vars = varsOf(second);
  assert.equal(second.status, 200);
  assert.ok(elapsed < 250, `a stale cache must answer immediately, took ${elapsed}ms`);
  assert.equal(vars.reschedule_enabled, "no"); // cached value, not KV's new one
  assert.equal(vars.escalation_enabled, "yes");

  const line = capture.lines.find((l) => l["event"] === "webhook");
  assert.ok(line !== undefined);
  assert.equal(line["degraded"], false);
  assert.equal(line["outcome"], "ok");
  const dep = capture.lines.find(
    (l) => l["event"] === "dependency" && l["request_id"] === "req-flag-stale-2",
  );
  assert.ok(dep !== undefined);
  assert.equal(dep["stale_ms"], 61_000);
  assert.equal(dep["kv_ms"], 0); // answered without reading KV
  capture.restore();
});
