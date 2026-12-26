import { test } from "node:test";
import assert from "node:assert/strict";
import { ALARM, captureLogs, clock, emptyStatus, makeWatchHost, okJson, recordingFetch } from "./fakes.ts";
import { STATE_KEY } from "../src/actors/watch.ts";
import type { WatchState } from "../src/state.ts";
import type { FetchLike } from "../src/checks.ts";

const TARGET = "https://hotline.test";
const ALERT_URL = "https://alerts.test/hook";

function stored(storage: { map: Map<string, unknown> }): WatchState | undefined {
  return storage.map.get(STATE_KEY) as WatchState | undefined;
}

test("start twice arms once: the second start changes nothing", async () => {
  const clk = clock(1_000_000);
  const host = makeWatchHost({ now: clk.now, target: TARGET, fetchFn: async () => emptyStatus(404) });
  assert.equal(host.storage.alarmAt, null);

  const first = await host.actor.start();
  assert.deepEqual(first, { armed: true, already_armed: false, recovered_lost_alarm: false, target: TARGET });
  assert.equal(host.storage.alarmAt, 1_000_000 + 20_000);
  const setAlarmCalls = host.storage.events.filter((e) => e.startsWith("setAlarm:"));
  assert.equal(setAlarmCalls.length, 1);

  clk.advance(7_000);
  const second = await host.actor.start();
  assert.deepEqual(second, { armed: true, already_armed: true, recovered_lost_alarm: false, target: TARGET });
  assert.equal(host.storage.alarmAt, 1_000_000 + 20_000);
  assert.equal(host.storage.events.filter((e) => e.startsWith("setAlarm:")).length, 1);

  const state = stored(host.storage);
  assert.equal(state?.armed, true);
  assert.equal(state?.started_at, 1_000_000);
});

test("a deleted alarm is re-armed by /start, which logs rearmed_lost_alarm at error level", async () => {
  const clk = clock(1_000_000);
  const host = makeWatchHost({ now: clk.now, target: TARGET, fetchFn: async () => emptyStatus(404) });
  await host.actor.start();
  const startedAt = stored(host.storage)?.started_at;
  host.storage.alarmAt = null;
  clk.advance(5_000);

  const logs = captureLogs();
  try {
    const again = await host.actor.start();
    assert.deepEqual(again, {
      armed: true,
      already_armed: false,
      recovered_lost_alarm: true,
      target: TARGET,
    });
    assert.equal(host.storage.alarmAt, 1_005_000 + 20_000);
    const rearmLines = logs.lines.filter((line) => line.event === "rearmed_lost_alarm");
    assert.equal(rearmLines.length, 1);
    assert.equal(rearmLines[0].level, "error");
    assert.equal(rearmLines[0].already_armed, false);
    assert.equal(rearmLines[0].old_alarm_at, null);
    const startLines = logs.lines.filter((line) => line.event === "rearmed_lost_alarm");
    assert.equal(startLines.length, 1);
    assert.equal(stored(host.storage)?.started_at, startedAt);
    assert.equal(stored(host.storage)?.armed, true);
  } finally {
    logs.restore();
  }
});

test("an alarm more than 60 s in the past is treated as lost and re-armed", async () => {
  const clk = clock(1_000_000);
  const host = makeWatchHost({ now: clk.now, target: TARGET, fetchFn: async () => emptyStatus(404) });
  await host.actor.start();
  assert.equal(host.storage.alarmAt, 1_020_000);

  clk.set(1_100_000);
  const again = await host.actor.start();
  assert.deepEqual(again, {
    armed: true,
    already_armed: false,
    recovered_lost_alarm: true,
    target: TARGET,
  });
  assert.equal(host.storage.alarmAt, 1_120_000);
  assert.equal(
    host.storage.events.filter((e) => e.startsWith("setAlarm:")).length,
    2,
  );
});

test("an alarm within the 60 s grace counts as running and is not re-armed", async () => {
  const clk = clock(1_000_000);
  const host = makeWatchHost({ now: clk.now, target: TARGET, fetchFn: async () => emptyStatus(404) });
  await host.actor.start();

  clk.set(1_070_000);
  const again = await host.actor.start();
  assert.deepEqual(again, {
    armed: true,
    already_armed: true,
    recovered_lost_alarm: false,
    target: TARGET,
  });
  assert.equal(host.storage.alarmAt, 1_020_000);
  assert.equal(host.storage.events.filter((e) => e.startsWith("setAlarm:")).length, 1);

  clk.set(1_080_000);
  const atBoundary = await host.actor.start();
  assert.equal(atBoundary.already_armed, true);
  assert.equal(atBoundary.recovered_lost_alarm, false);
  assert.equal(host.storage.alarmAt, 1_020_000);

  clk.set(1_080_001);
  const justPastBoundary = await host.actor.start();
  assert.equal(justPastBoundary.already_armed, false);
  assert.equal(justPastBoundary.recovered_lost_alarm, true);
  assert.equal(host.storage.alarmAt, 1_080_001 + 20_000);
});

test("an armed watchdog with no tick yet reports a stale status.json (503)", async () => {
  const clk = clock();
  const host = makeWatchHost({ now: clk.now, target: TARGET, fetchFn: async () => emptyStatus(404) });
  await host.actor.start();
  clk.advance(5_000);
  const payload = await host.actor.status();
  assert.equal(payload.armed, true);
  assert.equal(payload.last_tick_at, null);
  assert.equal(payload.stale, true);
  assert.equal(payload.overall, "up");
});

test("a healthy tick records results, keeps errors not_available, and re-arms", async () => {
  const clk = clock(100);
  const host = makeWatchHost({
    now: clk.now,
    target: TARGET,
    fetchFn: async (url) => {
      if (url === `${TARGET}/health/deep`) return okJson({ ok: true });
      if (url === `${TARGET}/metrics.json`) return emptyStatus(404);
      return emptyStatus(401);
    },
  });
  await host.actor.start();
  await host.actor.alarm(ALARM);

  const state = stored(host.storage);
  assert.equal(state?.last_tick_at, 100);
  assert.equal(state?.ticks.length, 1);
  assert.equal(state?.checks.deep.last_outcome, "pass");
  assert.equal(state?.checks.auth.last_outcome, "pass");
  assert.equal(state?.checks.webhook.last_outcome, "pass");
  assert.equal(state?.checks.errors.last_outcome, "unavailable");
  assert.equal(state?.checks.errors.state, "up");
  assert.equal(state?.incidents.length, 0);

  assert.equal(host.storage.alarmAt, 100 + 20_000);

  const payload = await host.actor.status();
  assert.equal(payload.overall, "up");
  assert.equal(payload.stale, false);
});

test("detection after two failed ticks, with the incident persisted", async () => {
  const clk = clock(0);
  const host = makeWatchHost({
    now: clk.now,
    target: TARGET,
    fetchFn: async (url) => {
      if (url === `${TARGET}/health/deep`) return emptyStatus(500);
      if (url === `${TARGET}/metrics.json`) return emptyStatus(404);
      return emptyStatus(401);
    },
  });
  await host.actor.start();

  await host.actor.alarm(ALARM);
  const afterOne = stored(host.storage);
  assert.equal(afterOne?.checks.deep.state, "up");
  assert.equal(afterOne?.checks.deep.consecutive_failures, 1);
  assert.equal(afterOne?.incidents.length, 0);

  clk.advance(20_000);
  await host.actor.alarm(ALARM);
  const afterTwo = stored(host.storage);
  assert.equal(afterTwo?.checks.deep.state, "down");
  assert.equal(afterTwo?.incidents.length, 1);
  assert.equal(afterTwo?.incidents[0].check, "deep");
  assert.equal(afterTwo?.incidents[0].started, 20_000);
  assert.equal(afterTwo?.incidents[0].ended, null);
  assert.equal(afterTwo?.incidents[0].reason, "http_500");

  const payload = await host.actor.status();
  assert.equal(payload.overall, "down");
  assert.equal(payload.open_incidents.length, 1);
  assert.equal(payload.open_incidents[0], "deep");
});

test("one blip is ignored; recovery also takes two ticks", async () => {
  const clk = clock(0);
  const deepShouldFail = { flag: false };
  const host = makeWatchHost({
    now: clk.now,
    target: TARGET,
    fetchFn: async (url) => {
      if (url === `${TARGET}/health/deep`) {
        return deepShouldFail.flag ? emptyStatus(500) : okJson({ ok: true });
      }
      if (url === `${TARGET}/metrics.json`) return emptyStatus(404);
      return emptyStatus(401);
    },
  });
  await host.actor.start();

  deepShouldFail.flag = true;
  await host.actor.alarm(ALARM);
  deepShouldFail.flag = false;
  clk.advance(20_000);
  await host.actor.alarm(ALARM);
  const state = stored(host.storage);
  assert.equal(state?.checks.deep.state, "up");
  assert.equal(state?.incidents.length, 0);
});

test("open door: a 200 on POST /mcp takes the auth check down", async () => {
  const clk = clock(0);
  const host = makeWatchHost({
    now: clk.now,
    target: TARGET,
    fetchFn: async (url) => {
      if (url === `${TARGET}/mcp`) return okJson({ jsonrpc: "2.0", result: {}, id: 1 }, 200);
      if (url === `${TARGET}/health/deep`) return okJson({ ok: true });
      if (url === `${TARGET}/metrics.json`) return emptyStatus(404);
      return emptyStatus(401);
    },
  });
  await host.actor.start();

  await host.actor.alarm(ALARM);
  clk.advance(20_000);
  await host.actor.alarm(ALARM);

  const state = stored(host.storage);
  assert.equal(state?.checks.auth.state, "down");
  assert.equal(state?.checks.auth.last_reason, "open_door");
  assert.equal(state?.incidents.length, 1);
  assert.equal(state?.incidents[0].check, "auth");
  assert.equal(state?.incidents[0].reason, "open_door");
  const payload = await host.actor.status();
  assert.equal(payload.overall, "down");
});

test("an alarm whose tick throws must still re-arm, and the next alarm works", async () => {
  const clk = clock(0);
  const host = makeWatchHost({
    now: clk.now,
    target: TARGET,
    fetchFn: async (url) => {
      if (url === `${TARGET}/health/deep`) return okJson({ ok: true });
      if (url === `${TARGET}/metrics.json`) return emptyStatus(404);
      return emptyStatus(401);
    },
  });
  await host.actor.start();

  host.storage.failNextPut = true;
  await host.actor.alarm(ALARM);
  assert.equal(stored(host.storage)?.last_tick_at, null);
  assert.equal(stored(host.storage)?.ticks.length, 0);
  assert.equal(host.storage.alarmAt, 20_000);

  clk.advance(20_000);
  await host.actor.alarm(ALARM);
  assert.notEqual(stored(host.storage), undefined);
  assert.equal(stored(host.storage)?.ticks.length, 1);
  assert.equal(host.storage.alarmAt, 40_000);
});

test("alerts: without ALERT_URL the incident records alert_sent false and an error-level alert line is logged", async () => {
  const clk = clock(0);
  const host = makeWatchHost({ now: clk.now, target: TARGET, fetchFn: async (url) => {
    if (url === `${TARGET}/health/deep`) return emptyStatus(500);
    if (url === `${TARGET}/metrics.json`) return emptyStatus(404);
    return emptyStatus(401);
  } });
  const logs = captureLogs();
  try {
    await host.actor.start();
    await host.actor.alarm(ALARM);
    clk.advance(20_000);
    await host.actor.alarm(ALARM);

    const state = stored(host.storage);
    assert.equal(state?.incidents.length, 1);
    assert.equal(state?.incidents[0].alert_sent, false);
    const alertLines = logs.lines.filter((line) => line.event === "alert");
    assert.equal(alertLines.length, 1);
    assert.equal(alertLines[0].level, "error");
    assert.equal(alertLines[0].alert_sent, false);
    assert.equal(alertLines[0].alert_url_set, false);
    assert.equal(alertLines[0].check, "deep");
    assert.equal(alertLines[0].change, "down");
  } finally {
    logs.restore();
  }
});

test("alerts: a change is POSTed to ALERT_URL after the re-arm, with one retry on failure", async () => {
  const clk = clock(0);
  const alertResponses = [500, 200];
  let alertCallsServed = 0;
  let impl: FetchLike = async () => emptyStatus(404);
  const host = makeWatchHost({ now: clk.now, target: TARGET, alertUrl: ALERT_URL, fetchFn: (url, init) => impl(url, init) });
  const { fetchFn, calls } = recordingFetch((call) => {
    if (call.url === ALERT_URL) {
      alertCallsServed++;
      return emptyStatus(alertResponses[alertCallsServed - 1] ?? 200);
    }
    if (call.url === `${TARGET}/health/deep`) return emptyStatus(500);
    if (call.url === `${TARGET}/metrics.json`) return emptyStatus(404);
    return emptyStatus(401);
  }, host.storage.events);
  impl = fetchFn;

  await host.actor.start();
  await host.actor.alarm(ALARM);
  clk.advance(20_000);
  await host.actor.alarm(ALARM);

  const alertCalls = calls.filter((c) => c.url === ALERT_URL);
  assert.equal(alertCalls.length, 2);
  const body = JSON.parse(alertCalls[0].init.body ?? "{}") as Record<string, unknown>;
  assert.equal(body.watchdog, "parcel-watchdog");
  assert.equal(body.check, "deep");
  assert.equal(body.change, "down");
  assert.equal(body.reason, "http_500");

  const state = stored(host.storage);
  assert.equal(state?.incidents.length, 1);
  assert.equal(state?.incidents[0].alert_sent, true);

  const events = host.storage.events;
  const alertMarker = events.findIndex((e) => e === `fetch:${ALERT_URL}`);
  assert.ok(alertMarker >= 0);
  const rearmBeforeAlert = events
    .map((e, i) => ({ e, i }))
    .filter(({ e, i }) => e.startsWith("setAlarm:") && i < alertMarker);
  assert.equal(rearmBeforeAlert.length >= 2, true);
  assert.equal(events[rearmBeforeAlert[rearmBeforeAlert.length - 1].i], `setAlarm:${40_000}`);
  assert.equal(host.storage.alarmAt, 40_000);
});

test("alerts: recovery also POSTs and marks recovery_alert_sent", async () => {
  const clk = clock(0);
  const healthy = { flag: false };
  const { fetchFn, calls } = recordingFetch((call) => {
    if (call.url === ALERT_URL) return emptyStatus(200);
    if (call.url === `${TARGET}/health/deep`) {
      return healthy.flag ? emptyStatus(500) : okJson({ ok: true });
    }
    if (call.url === `${TARGET}/metrics.json`) return emptyStatus(404);
    return emptyStatus(401);
  });
  const host = makeWatchHost({ now: clk.now, target: TARGET, alertUrl: ALERT_URL, fetchFn });

  await host.actor.start();
  healthy.flag = true;
  await host.actor.alarm(ALARM);
  clk.advance(20_000);
  await host.actor.alarm(ALARM);
  healthy.flag = false;
  clk.advance(20_000);
  await host.actor.alarm(ALARM);
  clk.advance(20_000);
  await host.actor.alarm(ALARM);

  const state = stored(host.storage);
  assert.equal(state?.checks.deep.state, "up");
  assert.equal(state?.incidents[0].ended, 60_000);
  assert.equal(state?.incidents[0].alert_sent, true);
  assert.equal(state?.incidents[0].recovery_alert_sent, true);

  const alertBodies = calls
    .filter((c) => c.url === ALERT_URL)
    .map((c) => JSON.parse(c.init.body ?? "{}") as Record<string, unknown>);
  assert.deepEqual(
    alertBodies.map((b) => [b.check, b.change]),
    [
      ["deep", "down"],
      ["deep", "up"],
    ],
  );
});

test("alerts: when every attempt fails the incident records alert_sent false", async () => {
  const clk = clock(0);
  const { fetchFn, calls } = recordingFetch((call) => {
    if (call.url === ALERT_URL) return emptyStatus(500);
    if (call.url === `${TARGET}/health/deep`) return emptyStatus(500);
    if (call.url === `${TARGET}/metrics.json`) return emptyStatus(404);
    return emptyStatus(401);
  });
  const host = makeWatchHost({ now: clk.now, target: TARGET, alertUrl: ALERT_URL, fetchFn });
  const logs = captureLogs();
  try {
    await host.actor.start();
    await host.actor.alarm(ALARM);
    clk.advance(20_000);
    await host.actor.alarm(ALARM);

    assert.equal(calls.filter((c) => c.url === ALERT_URL).length, 2);
    const state = stored(host.storage);
    assert.equal(state?.incidents[0].alert_sent, false);
    const alertLines = logs.lines.filter((line) => line.event === "alert");
    assert.equal(alertLines.length, 1);
    assert.equal(alertLines[0].alert_sent, false);
    assert.equal(alertLines[0].attempts, 2);
  } finally {
    logs.restore();
  }
});

test("tick logs carry the required fields, one JSON object per line", async () => {
  const clk = clock(0);
  const host = makeWatchHost({ now: clk.now, target: TARGET, fetchFn: async () => emptyStatus(404) });
  const logs = captureLogs();
  try {
    await host.actor.start();
    await host.actor.alarm(ALARM);
    const tickLines = logs.lines.filter((line) => line.event === "tick");
    assert.equal(tickLines.length, 1);
    assert.equal(tickLines[0].level, "info");
    assert.equal(typeof tickLines[0].ts, "string");
    assert.equal(tickLines[0].request_id, null);
    assert.equal(typeof tickLines[0].duration_ms, "number");
    assert.equal(tickLines[0].outcome, "ok");
    assert.equal(Array.isArray(tickLines[0].checks), true);
  } finally {
    logs.restore();
  }
});
