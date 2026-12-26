import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBearer, verifyWebhookSignature } from "../src/auth.ts";
import type { AuthResult } from "../src/auth.ts";
import { makeTestSigner } from "./fakes.ts";

const signer = makeTestSigner();

function expectAuthFailure(
  result: AuthResult,
  status: 401 | 503,
  reason?: string,
): void {
  assert.ok(!result.ok, "expected the check to fail");
  if (result.ok) return; // narrowed guard; never taken
  assert.equal(result.status, status);
  if (reason !== undefined) assert.equal(result.reason, reason);
}

test("bearer auth fails closed when MCP_TOKEN is not configured", () => {
  const result = checkBearer("Bearer whatever", undefined);
  expectAuthFailure(result, 503, "mcp_token_not_configured");
});

test("bearer auth rejects the wrong token with 401", () => {
  const result = checkBearer("Bearer wrong-token", "sekrit-token");
  expectAuthFailure(result, 401, "unauthorized");
});

test("bearer auth rejects a missing or malformed header with 401", () => {
  expectAuthFailure(checkBearer(null, "sekrit-token"), 401, "unauthorized");
  expectAuthFailure(checkBearer("Basic sekrit-token", "sekrit-token"), 401, "unauthorized");
  expectAuthFailure(checkBearer("", "sekrit-token"), 401, "unauthorized");
});

test("bearer auth accepts the right token", () => {
  const result = checkBearer("Bearer sekrit-token", "sekrit-token");
  assert.equal(result.ok, true);
});

test("webhook signature: valid signature passes", () => {
  const rawBody = JSON.stringify({
    data: { payload: { telnyx_end_user_target: "+65 9123 4501" } },
  });
  const ts = Math.floor(Date.now() / 1000);
  const result = verifyWebhookSignature({
    rawBody,
    timestampHeader: String(ts),
    signatureHeader: signer.sign(ts, rawBody),
    publicKeyBase64: signer.publicKeyBase64,
    nowMs: Date.now(),
  });
  assert.equal(result.ok, true);
});

test("webhook signature: tampered body is rejected", () => {
  const rawBody = '{"data":{"payload":{"a":1}}}';
  const ts = Math.floor(Date.now() / 1000);
  const signatureForOtherBody = signer.sign(ts, '{"data":{"payload":{"a":2}}}');
  const result = verifyWebhookSignature({
    rawBody,
    timestampHeader: String(ts),
    signatureHeader: signatureForOtherBody,
    publicKeyBase64: signer.publicKeyBase64,
    nowMs: Date.now(),
  });
  expectAuthFailure(result, 401, "bad_signature");
});

test("webhook signature: stale timestamp (older than 5 minutes) is rejected", () => {
  const rawBody = "{}";
  const nowMs = Date.now();
  const ts = Math.floor(nowMs / 1000) - 301; // 5 minutes and 1 second ago
  const result = verifyWebhookSignature({
    rawBody,
    timestampHeader: String(ts),
    signatureHeader: signer.sign(ts, rawBody),
    publicKeyBase64: signer.publicKeyBase64,
    nowMs,
  });
  expectAuthFailure(result, 401, "stale_timestamp");
});

test("webhook signature: timestamp too far in the future is rejected", () => {
  const rawBody = "{}";
  const nowMs = Date.now();
  const ts = Math.floor(nowMs / 1000) + 301;
  const result = verifyWebhookSignature({
    rawBody,
    timestampHeader: String(ts),
    signatureHeader: signer.sign(ts, rawBody),
    publicKeyBase64: signer.publicKeyBase64,
    nowMs,
  });
  expectAuthFailure(result, 401, "timestamp_in_future");
});

test("webhook signature: just inside the 5-minute window still passes", () => {
  const rawBody = "{}";
  const nowMs = Date.now();
  const ts = Math.floor(nowMs / 1000) - 295;
  const result = verifyWebhookSignature({
    rawBody,
    timestampHeader: String(ts),
    signatureHeader: signer.sign(ts, rawBody),
    publicKeyBase64: signer.publicKeyBase64,
    nowMs,
  });
  assert.equal(result.ok, true);
});

test("webhook signature: missing headers are rejected with 401", () => {
  const result = verifyWebhookSignature({
    rawBody: "{}",
    timestampHeader: null,
    signatureHeader: null,
    publicKeyBase64: signer.publicKeyBase64,
    nowMs: Date.now(),
  });
  expectAuthFailure(result, 401, "missing_timestamp_header");
});

test("webhook signature: signature of the wrong byte length is rejected", () => {
  const result = verifyWebhookSignature({
    rawBody: "{}",
    timestampHeader: String(Math.floor(Date.now() / 1000)),
    signatureHeader: Buffer.alloc(33).toString("base64"),
    publicKeyBase64: signer.publicKeyBase64,
    nowMs: Date.now(),
  });
  expectAuthFailure(result, 401, "signature_wrong_length");
});

test("webhook signature: missing public key fails closed with 503", () => {
  const result = verifyWebhookSignature({
    rawBody: "{}",
    timestampHeader: String(Math.floor(Date.now() / 1000)),
    signatureHeader: "AAAA",
    publicKeyBase64: undefined,
    nowMs: Date.now(),
  });
  expectAuthFailure(result, 503, "public_key_not_configured");
});

test("webhook signature: unparseable public key fails closed with 503", () => {
  const result = verifyWebhookSignature({
    rawBody: "{}",
    timestampHeader: "1",
    signatureHeader: "AAAA",
    publicKeyBase64: "not!base64!!!",
    nowMs: Date.now(),
  });
  expectAuthFailure(result, 503);
});
