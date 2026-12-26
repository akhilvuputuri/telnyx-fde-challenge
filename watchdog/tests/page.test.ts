import { test } from "node:test";
import assert from "node:assert/strict";
import { escapeHtml, renderStatusPage } from "../src/page.ts";
import type { StatusPayload } from "../src/state.ts";

const AMP = String.fromCharCode(38);
const LT = AMP + "lt;";
const GT = AMP + "gt;";
const QUOT = AMP + "quot;";
const APOS = AMP + "#39;";
const ESC_AMP = AMP + "amp;";

function hostilePayload(): StatusPayload {
  return {
    overall: "down",
    armed: true,
    stale: false,
    age_ms: 5_000,
    target: 'https://evil.test/<script>alert("x")</script>?a=1&b=2',
    started_at: "2027-01-01T00:00:00.000Z",
    last_tick_at: "2027-01-01T00:00:10.000Z",
    next_tick_at: "2027-01-01T00:00:30.000Z",
    checks: {
      deep: {
        state: "down",
        consecutive_failures: 2,
        consecutive_passes: 0,
        last_outcome: "fail",
        last_reason: "it's <img src=x onerror=\"alert(1)\">",
        last_latency_ms: 8_000,
        last_http_status: null,
      },
      auth: {
        state: "up",
        consecutive_failures: 0,
        consecutive_passes: 4,
        last_outcome: "pass",
        last_reason: null,
        last_latency_ms: 120,
        last_http_status: 401,
      },
      webhook: {
        state: "up",
        consecutive_failures: 0,
        consecutive_passes: 4,
        last_outcome: "pass",
        last_reason: null,
        last_latency_ms: 120,
        last_http_status: 401,
      },
      errors: {
        state: "up",
        consecutive_failures: 0,
        consecutive_passes: 0,
        last_outcome: "unavailable",
        last_reason: "not_available",
        last_latency_ms: 42,
        last_http_status: 404,
      },
    },
    open_incidents: ["deep"],
    incidents: [
      {
        check: "deep",
        started: "2027-01-01T00:00:10.000Z",
        started_ms: 1_700_000_000_000,
        ended: null,
        ended_ms: null,
        duration_ms: null,
        reason: '"><script>doom</script>',
        alert_sent: false,
        recovery_alert_sent: null,
      },
    ],
  };
}

test("escapeHtml escapes the dangerous five characters", () => {
  assert.equal(escapeHtml(`<a href="x">&'`), `${LT}a href=${QUOT}x${QUOT}${GT}${ESC_AMP}${APOS}`);
  assert.equal(escapeHtml(7), "7");
  assert.equal(escapeHtml(null), "null");
  assert.equal(escapeHtml("plain-123"), "plain-123");
});

test("the status page escapes every dynamic value it renders", () => {
  const html = renderStatusPage(hostilePayload());
  assert.equal(html.includes("<script"), false);
  assert.equal(html.includes("<img"), false);
  assert.ok(html.includes(`${LT}script${GT}`));
  assert.ok(html.includes(`${LT}img`));
  assert.ok(html.includes(`${QUOT}${GT}${LT}script${GT}`));
  assert.ok(html.includes(`a=1${ESC_AMP}b=2`));
  assert.ok(html.includes(APOS));
  assert.ok(html.includes(`it${APOS}s`));
});

test("the page is a self-contained phone-readable document that refreshes every 10 s", () => {
  const html = renderStatusPage(hostilePayload());
  assert.match(html, /^<!doctype html>/i);
  assert.ok(html.includes('<meta charset="utf-8">'));
  assert.ok(html.includes('<meta name="viewport" content="width=device-width, initial-scale=1">'));
  assert.ok(html.includes('<meta http-equiv="refresh" content="10">'));
  assert.ok(html.includes("<style>"));
  assert.equal(/<link\b/.test(html), false);
  assert.equal(/@import/.test(html), false);
  assert.ok(html.includes("<title>Parcel hotline watchdog</title>"));
});

test("the page shows every check and the incident list", () => {
  const html = renderStatusPage(hostilePayload());
  for (const name of ["deep", "auth", "webhook", "errors"]) {
    assert.ok(html.includes(name), `${name} should be visible`);
  }
  assert.ok(html.includes("down"));
  assert.ok(html.includes("Incidents"));
  assert.ok(html.includes("not_available"));
});

test("an empty incident list renders a placeholder instead of a table", () => {
  const payload = hostilePayload();
  payload.incidents = [];
  payload.overall = "up";
  const html = renderStatusPage(payload);
  assert.ok(html.includes("None recorded."));
});
