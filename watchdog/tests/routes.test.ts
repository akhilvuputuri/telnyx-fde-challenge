import { test } from "node:test";
import assert from "node:assert/strict";
import handler from "../src/index.ts";
import type { StatusPayload } from "../src/state.ts";
import { captureLogs } from "./fakes.ts";

const TARGET = "https://hotline.test";

function payload(overall: "up" | "down", stale: boolean): StatusPayload {
  return {
    overall,
    armed: true,
    stale,
    age_ms: stale ? 61_000 : 1_000,
    target: TARGET,
    started_at: "2027-01-01T00:00:00.000Z",
    last_tick_at: stale ? null : "2027-01-01T00:00:59.000Z",
    next_tick_at: "2027-01-01T00:01:19.000Z",
    checks: {
      deep: {
        state: overall,
        consecutive_failures: 0,
        consecutive_passes: 3,
        last_outcome: "pass",
        last_reason: null,
        last_latency_ms: 40,
        last_http_status: 200,
      },
      auth: {
        state: "up",
        consecutive_failures: 0,
        consecutive_passes: 3,
        last_outcome: "pass",
        last_reason: null,
        last_latency_ms: 40,
        last_http_status: 401,
      },
      webhook: {
        state: "up",
        consecutive_failures: 0,
        consecutive_passes: 3,
        last_outcome: "pass",
        last_reason: null,
        last_latency_ms: 40,
        last_http_status: 401,
      },
      errors: {
        state: "up",
        consecutive_failures: 0,
        consecutive_passes: 0,
        last_outcome: "unavailable",
        last_reason: "not_available",
        last_latency_ms: 30,
        last_http_status: 404,
      },
    },
    open_incidents: [],
    incidents: [],
  };
}

function makeEnv(statusPayload: StatusPayload): { env: Env; named: string[]; startCalls: () => number } {
  const named: string[] = [];
  let starts = 0;
  const stub = {
    start: async () => {
      starts++;
      return { armed: true, already_armed: starts > 1, target: TARGET };
    },
    status: async () => statusPayload,
  };
  const env = {
    WATCH: {
      idFromName: (name: string) => {
        named.push(name);
        return stub;
      },
    },
  } as unknown as Env;
  return { env, named, startCalls: () => starts };
}

async function call(env: Env, method: string, path: string): Promise<Response> {
  return handler.fetch(new Request(`https://watchdog.test${path}`, { method }), env);
}

test("GET /start arms the global Watch actor once and reports it", async () => {
  const { env, named, startCalls } = makeEnv(payload("up", false));
  const response = await call(env, "GET", "/start");
  assert.equal(response.status, 200);
  assert.equal((response.headers.get("content-type") ?? "").startsWith("application/json"), true);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.armed, true);
  assert.deepEqual(named, ["global"]);
  assert.equal(startCalls(), 1);
});

test("GET /status.json maps the payload to 200 when up and fresh", async () => {
  const { env } = makeEnv(payload("up", false));
  const response = await call(env, "GET", "/status.json");
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.overall, "up");
});

test("GET /status.json maps a stale payload to 503", async () => {
  const { env } = makeEnv(payload("up", true));
  const response = await call(env, "GET", "/status.json");
  assert.equal(response.status, 503);
});

test("GET /status.json maps a down payload to 503", async () => {
  const { env } = makeEnv(payload("down", false));
  const response = await call(env, "GET", "/status.json");
  assert.equal(response.status, 503);
});

test("GET / renders the HTML status page", async () => {
  const { env } = makeEnv(payload("up", false));
  const response = await call(env, "GET", "/");
  assert.equal(response.status, 200);
  assert.equal((response.headers.get("content-type") ?? "").startsWith("text/html"), true);
  const html = await response.text();
  assert.match(html, /^<!doctype html>/i);
  assert.ok(html.includes("Parcel hotline watchdog"));
});

test("wrong methods and unknown paths answer 405 and 404", async () => {
  const { env } = makeEnv(payload("up", false));
  assert.equal((await call(env, "POST", "/start")).status, 405);
  assert.equal((await call(env, "POST", "/status.json")).status, 405);
  assert.equal((await call(env, "GET", "/nope")).status, 404);
  const methodNotAllowed = await call(env, "POST", "/start");
  assert.deepEqual(await methodNotAllowed.json(), { error: "method not allowed" });
});

test("every route logs one JSON request line with request_id and duration_ms", async () => {
  const { env } = makeEnv(payload("up", false));
  const logs = captureLogs();
  try {
    const response = await call(env, "GET", "/status.json");
    assert.equal(response.status, 200);
    const requestLines = logs.lines.filter((line) => line.event === "request");
    assert.equal(requestLines.length === 1, true);
    assert.equal(typeof requestLines[0].ts, "string");
    assert.equal(requestLines[0].level, "info");
    assert.equal(requestLines[0].method, "GET");
    assert.equal(requestLines[0].path, "/status.json");
    assert.equal(requestLines[0].status, 200);
    assert.equal(typeof requestLines[0].request_id, "string");
    assert.equal(typeof requestLines[0].duration_ms, "number");
    for (const field of ["ts", "level", "event", "request_id", "duration_ms"]) {
      assert.ok(field in requestLines[0], `log line must carry ${field}`);
    }
  } finally {
    logs.restore();
  }
});
