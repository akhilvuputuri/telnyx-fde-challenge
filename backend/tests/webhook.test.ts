import { test } from "node:test";
import assert from "node:assert/strict";
import { handleVariablesWebhook } from "../src/webhook.ts";
import type { WebhookCallbackConfig } from "../src/webhook.ts";
import { captureLogs, makeFakeDeps, makeTestSigner } from "./fakes.ts";;

const signer = makeTestSigner();

function webhookBody(caller: { phone: string; callControlId?: string }): string {
  return JSON.stringify({
    data: {
      event_type: "dynamic_variables_resolved",
      payload: {
        telnyx_conversation_channel: "phone",
        telnyx_end_user_target: caller.phone,
        call_control_id:
          caller.callControlId ?? "37a7ac71-fc73-4c35-b03b-2b2f3b1a4e55",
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

interface CfgOverrides {
  flagsRead?: () => string | null;
  profileBroken?: boolean;
}

function cfg(overrides: CfgOverrides = {}): WebhookCallbackConfig {
  const deps = makeFakeDeps({
    flagsRead: overrides.flagsRead,
    backgroundFlags: false,
  });
  const wired = overrides.profileBroken === true
    ? {
        ...deps,
        profile: (digits: string) => {
          void digits;
          return {
            touch: () => Promise.reject(new Error("actor placement failed")),
          };
        },
      }
    : deps;
  return {
    requestId: "req-webhook",
    deps: wired,
    publicKey: signer.publicKeyBase64,
    budgetMs: 1_200,
  };
}

function varsOf(outcome: { body: unknown }): Record<string, string> {
  const body = outcome.body as { dynamic_variables: Record<string, string> };
  assert.ok("dynamic_variables" in body, "response must nest dynamic_variables");
  return body.dynamic_variables;
}

test("webhook: verified known caller gets their first name and an open parcel", async () => {
  const capture = captureLogs();
  const config = cfg();
  const rawBody = webhookBody({ phone: "+65 9123 4501" }); // Mei, MP1001 open
  try {
    const outcome = await handleVariablesWebhook(
      rawBody,
      signedHeaders(rawBody),
      config,
    );
    assert.equal(outcome.status, 200);
    const vars = varsOf(outcome);
    assert.deepEqual(Object.keys(vars).sort(), [
      "call_count",
      "caller_known",
      "escalation_enabled",
      "first_name",
      "open_tracking_number",
      "reschedule_enabled",
      "verified",
    ]);
    for (const value of Object.values(vars)) {
      assert.equal(typeof value, "string");
    }
    assert.equal(vars.caller_known, "yes");
    assert.equal(vars.first_name, "Mei");
    assert.equal(vars.call_count, "1");
    assert.equal(vars.open_tracking_number, "MP1001");
    assert.equal(vars.verified, "no");
    assert.equal(vars.reschedule_enabled, "yes");
    assert.equal(vars.escalation_enabled, "yes");
  } finally {
    capture.restore();
  }
});

test("webhook: the call counter increments per webhook call", async () => {
  const capture = captureLogs();
  const config = cfg();
  const rawBody = webhookBody({ phone: "+65 9123 4502" });
  try {
    const first = await handleVariablesWebhook(
      rawBody,
      signedHeaders(rawBody),
      config,
    );
    const second = await handleVariablesWebhook(rawBody, signedHeaders(rawBody), config);
    assert.equal(varsOf(first).call_count, "1");
    assert.equal(varsOf(second).call_count, "2");
  } finally {
    capture.restore();
  }
});

test("webhook: unknown caller is greeted as 'there' with no open parcel", async () => {
  const capture = captureLogs();
  const config = cfg();
  const rawBody = webhookBody({ phone: "+65 9999 0000" });
  const outcome = await handleVariablesWebhook(
    rawBody,
    signedHeaders(rawBody),
    config,
  );
  const vars = varsOf(outcome);
  assert.equal(vars.caller_known, "no");
  assert.equal(vars.first_name, "there");
  assert.equal(vars.open_tracking_number, "");
  assert.equal(vars.verified, "no");
  capture.restore();
});

test("webhook: a known caller with only delivered parcels has no open parcel and is never 'verified'", async () => {
  const capture = captureLogs();
  const config = cfg();
  const rawBody = webhookBody({ phone: "+65 9123 4505" }); // Aisha, delivered
  const outcome = await handleVariablesWebhook(
    rawBody,
    signedHeaders(rawBody),
    config,
  );
  const vars = varsOf(outcome);
  assert.equal(vars.caller_known, "yes");
  assert.equal(vars.first_name, "Aisha");
  assert.equal(vars.verified, "no"); // caller ID never authorises anything
  assert.equal(vars.open_tracking_number, "");
  capture.restore();
});

test("webhook: flags come from KV when they are set", async () => {
  const capture = captureLogs();
  const config = cfg({
    flagsRead: () =>
      JSON.stringify({ reschedule_enabled: false, escalation_enabled: true }),
  });
  const rawBody = webhookBody({ phone: "+65 9123 4501" });
  const outcome = await handleVariablesWebhook(
    rawBody,
    signedHeaders(rawBody),
    config,
  );
  const vars = varsOf(outcome);
  assert.equal(vars.reschedule_enabled, "no");
  assert.equal(vars.escalation_enabled, "yes");
  capture.restore();
});

test("webhook: failing KV degrades to default flags and logs degraded:true", async () => {
  const capture = captureLogs();
  const config = cfg({
    flagsRead: () => {
      throw new Error("kv unavailable");
    },
  });
  const rawBody = webhookBody({ phone: "+65 9123 4501" });
  const outcome = await handleVariablesWebhook(
    rawBody,
    signedHeaders(rawBody),
    config,
  );
  assert.equal(outcome.status, 200);
  const vars = varsOf(outcome);
  // Safe defaults when KV fails:
  assert.equal(vars.reschedule_enabled, "yes");
  assert.equal(vars.escalation_enabled, "yes");
  const line = capture.lines.find((l) => l["event"] === "webhook");
  assert.ok(line !== undefined);
  assert.equal(line["degraded"], true);
  assert.match(String(line["reason"]), /flags_error/);
  capture.restore();
});

test("webhook: failing profile actor degrades call_count and logs degraded:true", async () => {
  const capture = captureLogs();
  const config = cfg({ profileBroken: true });
  const rawBody = webhookBody({ phone: "+65 9123 4501" });
  const outcome = await handleVariablesWebhook(
    rawBody,
    signedHeaders(rawBody),
    config,
  );
  assert.equal(outcome.status, 200);
  const vars = varsOf(outcome);
  // The identity still comes from the seed table (in-memory, always works):
  assert.equal(vars.caller_known, "yes");
  assert.equal(vars.first_name, "Mei");
  // But the call counter degraded to its safe default:
  assert.equal(vars.call_count, "1");
  const line = capture.lines.find((l) => l["event"] === "webhook");
  assert.equal(line!["degraded"], true);
  assert.match(String(line!["reason"]), /profile_error/);
  capture.restore();
});

test("webhook: tampered signature is rejected with 401", async () => {
  const capture = captureLogs();
  const config = cfg();
  const rawBody = webhookBody({ phone: "+65 9123 4501" });
  const outcome = await handleVariablesWebhook(
    rawBody,
    {
      timestampHeader: String(Math.floor(Date.now() / 1000)),
      signatureHeader: Buffer.alloc(64, 7).toString("base64"),
    },
    config,
  );
  assert.equal(outcome.status, 401);
  capture.restore();
});

test("webhook: missing public key fails closed with 503", async () => {
  const capture = captureLogs();
  const config = cfg();
  const rawBody = webhookBody({ phone: "+65 9123 4501" });
  const outcome = await handleVariablesWebhook(rawBody, signedHeaders(rawBody), {
    ...config,
    publicKey: undefined,
  });
  assert.equal(outcome.status, 503);
  capture.restore();
});

test("webhook: KV slower than the budget degrades and answers in time", async () => {
  const capture = captureLogs();
  // KV answers after 800 ms; the webhook's own budget is only 300 ms here.
  const deps = makeFakeDeps({ kvReadMs: 800, backgroundFlags: false });
  const rawBody = webhookBody({ phone: "+65 9123 4501" });
  const startedAt = Date.now();
  const outcome = await handleVariablesWebhook(
    rawBody,
    signedHeaders(rawBody),
    {
      requestId: "req-slow-kv",
      deps,
      publicKey: signer.publicKeyBase64,
      budgetMs: 300,
    },
  );
  const elapsed = Date.now() - startedAt;
  assert.equal(outcome.status, 200);
  assert.ok(elapsed < 700, `webhook should return within its budget, took ${elapsed}ms`);
  assert.equal(varsOf(outcome).reschedule_enabled, "yes"); // defaults
  const line = capture.lines.find((l) => l["event"] === "webhook");
  assert.equal(line!["degraded"], true);
  capture.restore();
});

test("webhook: log lines are one JSON object each, with masking and no phone leak", async () => {
  const capture = captureLogs();
  const config = cfg();
  const rawBody = webhookBody({ phone: "+65 9123 4501" });
  await handleVariablesWebhook(rawBody, signedHeaders(rawBody), config);

  const line = capture.lines.find((l) => l["event"] === "webhook");
  assert.ok(line !== undefined);
  assert.ok(typeof line["ts"] === "string");
  assert.ok(typeof line["level"] === "string");
  assert.ok(typeof line["request_id"] === "string");
  assert.equal(typeof line["duration_ms"], "number");

  // call_control_id becomes the trace id when there is no conversation id:
  assert.equal(line["trace_id"], "37a7ac71-fc73-4c35-b03b-2b2f3b1a4e55");

  // Phone numbers are masked, never logged in full — anywhere:
  // ('+65 9123 4501' -> digits '6591234501' -> six stars + last four)
  assert.equal(line["caller_masked"], "******4501");
  for (const s of capture.strings) {
    assert.ok(!s.includes("9123"), `log line leaks the caller number: ${s}`);
  }
  capture.restore();
});
