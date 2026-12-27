import { test } from "node:test";
import assert from "node:assert/strict";
import { deepHealth } from "../src/health.ts";
import { captureLogs } from "./fakes.ts";

const HANG: () => Promise<string | null> = () => new Promise(() => {});

const settle: () => Promise<void> = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeTestEnv(
  flagsGet: () => Promise<string | null>,
  ping: () => Promise<{ ok: boolean }>,
): Env {
  const stubNamespace = () => ({ idFromName: () => ({}) });
  return {
    PARCEL: { idFromName: () => ({ ping }) },
    DELIVERY_SLOT: stubNamespace(),
    CALLER_PROFILE: stubNamespace(),
    CALL_SESSION: stubNamespace(),
    METRICS: stubNamespace(),
    FLAGS: { get: flagsGet },
  } as unknown as Env;
}

async function healthDeepLog(
  capture: ReturnType<typeof captureLogs>,
): Promise<Record<string, unknown>> {
  const lines = capture.lines.filter((l) => l.event === "health_deep");
  assert.equal(lines.length, 1);
  return lines[0]!;
}

test("a KV timeout is logged as 'kv: timeout after 3000ms', not [object Object]", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const capture = captureLogs();
  const env = makeTestEnv(HANG, async () => ({ ok: true }));
  try {
    const pending = deepHealth(env);
    await settle();
    t.mock.timers.tick(3000);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.checks.kv.ok, false);
    assert.equal(result.checks.kv.error, "timeout after 3000ms");
    assert.equal(result.checks.actor.ok, true);
    assert.equal(result.checks.mcp_tools_list.ok, true);

    const logged = await healthDeepLog(capture);
    assert.equal(logged.level, "error");
    assert.equal(logged.outcome, "failed");
    assert.equal(logged.error, "kv: timeout after 3000ms");
    assert.ok(!capture.strings.some((s) => s.includes("[object Object]")));
  } finally {
    capture.restore();
  }
});

test("two failed checks are both named in one error line", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const capture = captureLogs();
  const env = makeTestEnv(HANG, async () => ({ ok: false }));
  try {
    const pending = deepHealth(env);
    await settle();
    t.mock.timers.tick(3000);
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.checks.kv.error, "timeout after 3000ms");
    assert.equal(result.checks.actor.error, "actor ping did not return ok");

    const logged = await healthDeepLog(capture);
    assert.equal(logged.level, "error");
    assert.equal(
      logged.error,
      "kv: timeout after 3000ms; actor: actor ping did not return ok",
    );
    assert.ok(!capture.strings.some((s) => s.includes("[object Object]")));
  } finally {
    capture.restore();
  }
});
