// Fail-closed auth.
//
// /mcp requires  Authorization: Bearer <MCP_TOKEN>
//    - 503 when MCP_TOKEN is not configured, 401 when it does not match.
//    - Compared in constant time (sha256 + timingSafeEqual over fixed-length
//      digests, so the comparison length does not leak the token's).
//
// /webhook/variables requires a valid Telnyx Ed25519 signature over
// `${timestamp}|${rawBody}`, delivered in headers
//    telnyx-signature-ed25519 (base64, 64 bytes)
//    telnyx-timestamp      (unix seconds)
// verified with TELNYX_PUBLIC_KEY (base64, raw 32-byte Ed25519 public key).
// Timestamps older than 5 minutes are rejected, as are ones more than
// 5 minutes in the future (replay window both ways).
//    - 503 when the key is missing or unparseable, 401 on any other failure.

import {
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as ed25519Verify,
} from "node:crypto";

export type AuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; reason: string };

export const MCP_TOKEN_ENV = "MCP_TOKEN";
export const TELNYX_PUBLIC_KEY_ENV = "TELNYX_PUBLIC_KEY";
export const TIMESTAMP_HEADER = "telnyx-timestamp";
export const SIGNATURE_HEADER = "telnyx-signature-ed25519";
export const SIGNATURE_MAX_AGE_SECONDS = 300; // 5 minutes

// Raw 32-byte Ed25519 public key prefixed with its fixed DER SPKI header.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export function timingSafeStringsMatch(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a).digest();
  const digestB = createHash("sha256").update(b).digest();
  return timingSafeEqual(digestA, digestB);
}

export function checkBearer(
  authorization: string | null,
  token: string | undefined,
): AuthResult {
  if (token === undefined || token === "") {
    return { ok: false, status: 503, reason: "mcp_token_not_configured" };
  }
  const presented =
    authorization !== null && authorization.startsWith("Bearer ")
      ? authorization.slice("Bearer ".length)
      : "";
  if (!timingSafeStringsMatch(presented, token)) {
    return { ok: false, status: 401, reason: "unauthorized" };
  }
  return { ok: true };
}

export interface WebhookSignatureInput {
  rawBody: string;
  timestampHeader: string | null;
  signatureHeader: string | null;
  // base64 of the raw 32-byte Ed25519 public key (TELNYX_PUBLIC_KEY)
  publicKeyBase64: string | undefined;
  nowMs: number;
}

export function verifyWebhookSignature(
  input: WebhookSignatureInput,
): AuthResult {
  const publicKeyBase64 = input.publicKeyBase64;
  if (publicKeyBase64 === undefined || publicKeyBase64.trim() === "") {
    return { ok: false, status: 503, reason: "public_key_not_configured" };
  }

  let keyObject: ReturnType<typeof createPublicKey>;
  try {
    const raw = Buffer.from(publicKeyBase64.trim(), "base64");
    if (raw.length !== 32) {
      return { ok: false, status: 503, reason: "public_key_invalid_length" };
    }
    keyObject = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: "der",
      type: "spki",
    });
  } catch {
    return { ok: false, status: 503, reason: "public_key_unparseable" };
  }

  const timestampHeader = input.timestampHeader;
  const signatureHeader = input.signatureHeader;
  if (timestampHeader === null || timestampHeader === "") {
    return { ok: false, status: 401, reason: "missing_timestamp_header" };
  }
  if (signatureHeader === null || signatureHeader === "") {
    return { ok: false, status: 401, reason: "missing_signature_header" };
  }

  const seconds = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(seconds)) {
    return { ok: false, status: 401, reason: "invalid_timestamp" };
  }
  const ageSeconds = input.nowMs / 1000 - seconds;
  if (ageSeconds > SIGNATURE_MAX_AGE_SECONDS) {
    return { ok: false, status: 401, reason: "stale_timestamp" };
  }
  if (ageSeconds < -SIGNATURE_MAX_AGE_SECONDS) {
    return { ok: false, status: 401, reason: "timestamp_in_future" };
  }

  let signature: Buffer;
  try {
    signature = Buffer.from(signatureHeader, "base64");
  } catch {
    return { ok: false, status: 401, reason: "signature_not_base64" };
  }
  if (signature.length !== 64) {
    return { ok: false, status: 401, reason: "signature_wrong_length" };
  }

  const signedMessage = Buffer.from(`${timestampHeader}|${input.rawBody}`);
  const valid = ed25519Verify(null, signedMessage, keyObject, signature);
  if (!valid) {
    return { ok: false, status: 401, reason: "bad_signature" };
  }
  return { ok: true };
}
