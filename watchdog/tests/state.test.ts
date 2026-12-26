import { test } from "node:test";
import assert from "node:assert/strict";
import type { CheckName, CheckResult } from "../src/checks.ts";
import { applyTick, buildStatus, initState, statusHttpStatus } from "../src/state.ts";
import type { TickRecord } from "../src/state.ts";

const R = (
  name: CheckName,
  outcome: "pass" | "fail" | "unavailable",
  reason: string | null = null,
  latency = 12,
  status: number | null = 200,
): CheckResult => ({
  name,
  outcome,
  reason,
  http_status: status,
  latency_ms: latency,
  error_detail: null,
});

const HEALTHY = (at: number, latency = 10): TickRecord => ({
  at,
  checks: [
    R("deep", "pass", null, latency),
    R("auth", "pass", null, latency),
    R("webhook", "pass", null, latency),
    R("errors", "unavailable", "not_available", latency, 404),
  ],
});

test("a check goes down only after two consecutive failures, and the incident opens then", () => {
  const first = applyTick(initState(), { at: 1_000, checks: [R("deep", "fail", "http_500", 10, 500)] });
  assert.equal(first.state.checks.deep.state, "up");
  assert.equal(first.state.checks.deep.consecutive_failures, 1);
  assert.equal(first.state.incidents.length, 0);
  assert.deepEqual(first.changes, []);

  const second = applyTick(first.state, {
    at: 21_000,
    checks: [R("deep", "fail", "http_500", 10, 500)],
  });
  assert.equal(second.state.checks.deep.state, "down");
  assert.equal(second.state.checks.deep.consecutive_failures, 2);
  assert.equal(second.state.incidents.length, 1);
  assert.equal(second.state.incidents[0].check, "deep");
  assert.equal(second.state.incidents[0].started, 21_000);
  assert.equal(second.state.incidents[0].ended, null);
  assert.equal(second.state.incidents[0].reason, "http_500");
  assert.equal(second.changes.length, 1);
  assert.equal(second.changes[0].change, "down");
  assert.equal(second.state.last_tick_at, 21_000);
});

test("a third failure keeps the single open incident, no duplicate", () => {
  const one = applyTick(initState(), { at: 0, checks: [R("deep", "fail", "http_500")] }).state;
  const two = applyTick(one, { at: 20_000, checks: [R("deep", "fail", "http_500")] }).state;
  assert.equal(two.checks.deep.state, "down");
  const three = applyTick(two, { at: 40_000, checks: [R("deep", "fail", "http_500")] });
  assert.equal(three.state.incidents.length, 1);
  assert.deepEqual(three.changes, []);
});

test("one blip between failures is ignored", () => {
  let state = initState();
  state = applyTick(state, { at: 0, checks: [R("deep", "fail", "http_500")] }).state;
  state = applyTick(state, { at: 20_000, checks: [R("deep", "pass")] }).state;
  assert.equal(state.checks.deep.consecutive_failures, 0);
  assert.equal(state.checks.deep.consecutive_passes, 1);
  state = applyTick(state, { at: 40_000, checks: [R("deep", "fail", "http_500")] }).state;
  assert.equal(state.checks.deep.state, "up");
  assert.equal(state.checks.deep.consecutive_failures, 1);
  state = applyTick(state, { at: 60_000, checks: [R("deep", "pass")] }).state;
  assert.equal(state.checks.deep.state, "up");
  assert.equal(state.incidents.length, 0);
});

test("recovery needs two consecutive passes and then closes the incident", () => {
  let state = initState();
  state = applyTick(state, { at: 0, checks: [R("deep", "fail", "http_500")] }).state;
  state = applyTick(state, { at: 20_000, checks: [R("deep", "fail", "http_500")] }).state;
  assert.equal(state.checks.deep.state, "down");

  const onePass = applyTick(state, { at: 40_000, checks: [R("deep", "pass")] });
  assert.equal(onePass.state.checks.deep.state, "down");
  assert.equal(onePass.state.incidents[0].ended, null);
  assert.deepEqual(onePass.changes, []);

  const twoPasses = applyTick(onePass.state, { at: 60_000, checks: [R("deep", "pass")] });
  assert.equal(twoPasses.state.checks.deep.state, "up");
  assert.equal(twoPasses.state.incidents[0].ended, 60_000);
  assert.equal(twoPasses.state.incidents[0].started, 20_000);
  assert.equal(twoPasses.changes[0].change, "up");
  assert.equal(twoPasses.changes[0].incident, twoPasses.state.incidents[0]);
  const view = buildStatus(twoPasses.state, { now: 61_000, target: "t", alarmAt: null });
  assert.equal(view.incidents[0].duration_ms, 40_000);
  assert.equal(view.incidents[0].recovery_alert_sent, null);
});

test("unavailable leaves pass/fail streaks untouched but records the result", () => {
  const afterFail = applyTick(initState(), {
    at: 0,
    checks: [R("errors", "fail", "error_rate:dep:kv", 15, 200)],
  }).state;
  assert.equal(afterFail.checks.errors.consecutive_failures, 1);
  const after = applyTick(afterFail, {
    at: 20_000,
    checks: [R("errors", "unavailable", "not_available", 9, 404)],
  });
  assert.equal(after.state.checks.errors.consecutive_failures, 1);
  assert.equal(after.state.checks.errors.consecutive_passes, 0);
  assert.equal(after.state.checks.errors.state, afterFail.checks.errors.state);
  assert.equal(after.state.checks.errors.last_outcome, "unavailable");
  assert.equal(after.state.checks.errors.last_reason, "not_available");
  assert.equal(after.state.checks.errors.last_http_status, 404);
  assert.deepEqual(after.changes, []);
});

test("four checks can change state in the same tick", () => {
  const failing = (): CheckResult[] => [
    R("deep", "fail", "http_500", 5, 500),
    R("auth", "fail", "open_door", 5, 200),
    R("webhook", "fail", "secret_missing", 5, 503),
    R("errors", "fail", "error_rate:dep:kv", 5, 200),
  ];
  const first = applyTick(initState(), { at: 0, checks: failing() });
  assert.equal(first.changes.length, 0);
  const second = applyTick(first.state, { at: 20_000, checks: failing() });
  assert.equal(second.changes.length, 4);
  assert.equal(second.state.incidents.length, 4);
  assert.deepEqual(second.changes.map((c) => c.change), ["down", "down", "down", "down"]);
  assert.deepEqual(second.changes.map((c) => c.reason), [
    "http_500",
    "open_door",
    "secret_missing",
    "error_rate:dep:kv",
  ]);
});

test("ticks are capped at the most recent 200", () => {
  let state = initState();
  for (let i = 0; i < 205; i++) {
    state = applyTick(state, HEALTHY(i * 20_000)).state;
  }
  assert.equal(state.ticks.length, 200);
  assert.equal(state.ticks[0].at, 5 * 20_000);
  assert.equal(state.ticks[199].at, 204 * 20_000);
});

test("incidents are capped at 50 while the open one survives", () => {
  let state = initState();
  const flap = (base: number) => {
    state = applyTick(state, { at: base, checks: [R("deep", "fail", "http_500")] }).state;
    state = applyTick(state, { at: base + 20_000, checks: [R("deep", "fail", "http_500")] }).state;
    state = applyTick(state, { at: base + 40_000, checks: [R("deep", "pass")] }).state;
    state = applyTick(state, { at: base + 60_000, checks: [R("deep", "pass")] }).state;
  };
  for (let i = 0; i < 49; i++) {
    flap(i * 80_000);
  }
  assert.equal(state.incidents.length, 49);

  state = applyTick(state, { at: 49 * 80_000, checks: [R("auth", "fail", "open_door")] }).state;
  state = applyTick(state, {
    at: 49 * 80_000 + 20_000,
    checks: [R("auth", "fail", "open_door")],
  }).state;
  assert.equal(state.incidents.length, 50);
  assert.equal(state.incidents.some((i) => i.check === "auth" && i.ended === null), true);

  const before = state.incidents[0].started;
  flap(50 * 80_000);
  assert.equal(state.incidents.length, 50);
  assert.equal(state.incidents.some((i) => i.check === "auth" && i.ended === null), true);
  assert.equal(state.incidents[0].started, before + 80_000);
});

test("overall is up while every check is up, down once one goes down", () => {
  const healthy = applyTick(initState(), HEALTHY(0)).state;
  const up = buildStatus(healthy, { now: 10_000, target: "t", alarmAt: 20_000 });
  assert.equal(up.overall, "up");
  const down = applyTick(
    applyTick(healthy, { at: 20_000, checks: [R("deep", "fail", "http_500")] }).state,
    { at: 40_000, checks: [R("deep", "fail", "http_500")] },
  ).state;
  assert.equal(buildStatus(down, { now: 41_000, target: "t", alarmAt: 60_000 }).overall, "down");
});

test("stale is true before the first tick and more than 60 s after the last one", () => {
  const neverTicked = buildStatus(initState(), { now: 5_000, target: "t", alarmAt: null });
  assert.equal(neverTicked.stale, true);
  assert.equal(neverTicked.last_tick_at, null);
  assert.equal(neverTicked.age_ms, null);

  const ticked = applyTick(initState(), HEALTHY(10_000)).state;
  const exactlySixty = buildStatus(ticked, { now: 70_000, target: "t", alarmAt: null });
  assert.equal(exactlySixty.stale, false);
  assert.equal(exactlySixty.age_ms, 60_000);
  const justOver = buildStatus(ticked, { now: 70_001, target: "t", alarmAt: null });
  assert.equal(justOver.stale, true);
});

test("status.json maps up+fresh to 200 and down or stale to 503", () => {
  const target = "https://hotline.test";
  const up = buildStatus(applyTick(initState(), HEALTHY(0)).state, { now: 10_000, target, alarmAt: 20_000 });
  assert.equal(statusHttpStatus(up), 200);

  const staleUp = buildStatus(applyTick(initState(), HEALTHY(0)).state, {
    now: 61_000,
    target,
    alarmAt: 20_000,
  });
  assert.equal(staleUp.stale, true);
  assert.equal(statusHttpStatus(staleUp), 503);

  const down = applyTick(
    applyTick(applyTick(initState(), HEALTHY(0)).state, {
      at: 20_000,
      checks: [R("deep", "fail", "http_500")],
    }).state,
    { at: 40_000, checks: [R("deep", "fail", "http_500")] },
  ).state;
  const downFresh = buildStatus(down, { now: 42_000, target, alarmAt: 60_000 });
  assert.equal(downFresh.overall, "down");
  assert.equal(downFresh.stale, false);
  assert.equal(statusHttpStatus(downFresh), 503);

  const downStale = buildStatus(down, { now: 101_000, target, alarmAt: 60_000 });
  assert.equal(statusHttpStatus(downStale), 503);
});
