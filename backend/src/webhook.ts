// The assistant's dynamic-variables webhook (POST /webhook/variables).
//
// Verified fail-closed with Telnyx's Ed25519 signature over
// `${timestamp}|${rawBody}`. Answers within a 2.4 s budget — inside the
// assistant's 3 s webhook timeout — no matter what the dependencies do:
// the greeting identity comes from the CallerProfile actor (which only
// ever records parcels this phone verified on a call — caller ID is
// spoofable, so it is used for the greeting only, never for
// authorisation), the call counter from the same actor, and the flags
// from the KV cache. If a dependency is slow or fails, we still return
// 200 with safe defaults and log `degraded: true` with the reason.

import { verifyWebhookSignature } from "./auth.ts";
import { callerPhone, maskPhone, withTimeout } from "./util.ts";
import { usableValue, usableConversationId } from "./meta.ts";
import { logLine, errorMessage } from "./log.ts";
import type { HotlineDeps } from "./deps.ts";
import { MetricsRecorder } from "./metrics.ts";
import { DEFAULT_FLAGS, FLAGS_BUDGET_MS } from "./flags.ts";
import type { FlagSource, Flags } from "./flags.ts";
import type { TraceSpan } from "./actors/callSession.ts";
import { openSpanWrite } from "./trace.ts";

export const WEBHOOK_BUDGET_MS = 2_400;

export interface WebhookCallbackConfig {
  requestId: string;
  deps: HotlineDeps;
  // TELNYX_PUBLIC_KEY (base64, raw 32 bytes); undefined => 503, fail closed.
  publicKey: string | undefined;
  budgetMs?: number;
  // Metric samples for this request accumulate here (spec 16); a throwaway
  // recorder is used when the caller does not supply one.
  metrics?: MetricsRecorder;
}

export interface WebhookSignatureHeaders {
  timestampHeader: string | null;
  signatureHeader: string | null;
}

// All response values must be strings; nested under dynamic_variables
// (a flat object is ignored by the assistant).
export type DynamicVariables = Record<string, string>;

export interface WebhookOutcome {
  status: number;
  body:
    | { dynamic_variables: DynamicVariables }
    | { error: string };
}

interface WebhookPayload {
  endUserTarget: string; // caller phone (E.164-ish), spoofable: greeting only
  callControlId: string | null;
  conversationId: string | null;
}

function extractPayload(parsed: unknown): WebhookPayload | null {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const data = (parsed as Record<string, unknown>)["data"];
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    return null;
  }
  const payload = (data as Record<string, unknown>)["payload"];
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  // Read through the same rules as the MCP _meta values: a non-string, an
  // empty string or an unfilled {{placeholder}} is unusable (a placeholder
  // caller must never reach CallerProfile). The conversation id must also be
  // a UUID; the call control id has no UUID rule.
  const endUserTarget =
    usableValue(record["telnyx_end_user_target"]) ?? usableValue(record["from"]) ?? "";
  const callControlId = usableValue(record["call_control_id"]);
  const conversationId = usableConversationId(record["telnyx_conversation_id"]);
  return { endUserTarget, callControlId, conversationId };
}

export async function handleVariablesWebhook(
  rawBody: string,
  headers: WebhookSignatureHeaders,
  cfg: WebhookCallbackConfig,
): Promise<WebhookOutcome> {
  const start = cfg.deps.now();
  const requestId = cfg.requestId;
  const now = () => cfg.deps.now();
  const budget = cfg.budgetMs ?? WEBHOOK_BUDGET_MS;
  const metrics = cfg.metrics ?? new MetricsRecorder();

  const finish = (outcome: WebhookOutcome, extra: Record<string, unknown>): WebhookOutcome => {
    const durationMs = now() - start;
    // The request's own sample: a 5xx or a degraded response is an error;
    // a 401 (signature reject) is the refusal, everything else counts plain.
    metrics.add({
      name: "webhook:variables",
      ms: durationMs,
      error: outcome.status >= 500 || extra["degraded"] === true,
      refused: outcome.status === 401,
    });
    logLine("info", "webhook", {
      request_id: requestId,
      ...extra,
      duration_ms: durationMs,
    });
    return outcome;
  };

  const sig = verifyWebhookSignature({
    rawBody,
    timestampHeader: headers.timestampHeader,
    signatureHeader: headers.signatureHeader,
    publicKeyBase64: cfg.publicKey,
    nowMs: now(),
  });
  if (!sig.ok) {
    return finish(
      { status: sig.status, body: { error: sig.reason } },
      {
        conversation_id: null,
        call_control_id: null,
        trace_id: null,
        outcome: "rejected",
        reason: sig.reason,
        degraded: false,
        // No flags were fetched, and nothing was sent back.
        reschedule_enabled: null,
        escalation_enabled: null,
        flags_source: null,
      },
    );
  }

  let payload: WebhookPayload | null = null;
  try {
    payload = extractPayload(JSON.parse(rawBody));
  } catch {
    payload = null;
  }

  const traceId = payload !== null ? (payload.conversationId ?? payload.callControlId) : null;
  const digits = payload !== null ? callerPhone(payload.endUserTarget) : "";

  // Spec 25: start one span write for the conversation in parallel with the
  // lookups below. `warm()` sends a real, read-only RPC (trace()) first —
  // also in parallel with the lookups — so the shared CallSession actor is
  // warm before the first verify of a live call instead of costing its
  // 728 ms cold start there. The webhook never waits for either call past
  // the moment its own answer is ready, and a slow or failed call never
  // counts as degraded; every rejection is handled and logged.
  const spanWrite =
    payload !== null && payload.conversationId !== null
      ? openSpanWrite(
          () => cfg.deps.session(payload!.conversationId as string),
          payload.conversationId,
          requestId,
          now,
        )
      : null;
  spanWrite?.warm();

  // Run the two dependencies concurrently under the remaining budget.
  const deadline = start + budget;
  const remaining = deadline - now();

  // The span's deps, filled as each lookup settles (a dep the webhook never
  // waited on has no entry — e.g. no usable caller means no profile read).
  let kvDep: TraceSpan["deps"][number] | null = null;
  let profileDep: TraceSpan["deps"][number] | null = null;

  const flagsStart = now();
  const flagsRace = withTimeout(
    Promise.resolve(cfg.deps.flags.get(Math.min(FLAGS_BUDGET_MS, remaining))),
    Math.max(remaining, 1),
  );

  // No usable caller (a missing or unfilled-placeholder target over chat
  // strips to no digits) means there is no profile to read: the greeting
  // falls back to its safe defaults.
  const profileStart = now();
  const profilePromise =
    payload === null || digits === ""
      ? Promise.resolve(null)
      : cfg.deps.profile(digits).touch(now());
  const profileRace = withTimeout(profilePromise, Math.max(deadline - now(), 1));

  const [flagsOutcome, profileOutcome] = await Promise.all([
    flagsRace.then((r) => {
      const ms = now() - flagsStart;
      kvDep = { dep: "kv.flags", ms, outcome: r.ok ? "ok" : r.timedOut ? "timeout" : "error" };
      // A dependency call is an error when it failed or timed out, or when
      // the flags could only be served from defaults (any degraded value).
      metrics.add({
        name: "dep:kv",
        ms,
        error: !r.ok || r.value.degraded !== null,
        refused: false,
      });
      logLine("info", "dependency", {
        request_id: requestId,
        trace_id: traceId,
        dep: "kv.flags",
        outcome: r.ok ? "ok" : r.timedOut ? "timeout" : "error",
        duration_ms: ms,
        kv_ms: ms,
        degraded: r.ok ? null : r.error ?? "timeout",
        // How stale the served value was (null unless answered from a
        // 60 s-10 min old cache without waiting for KV).
        stale_ms: r.ok ? r.value.stale_ms : null,
      });
      return r;
    }),
    profileRace.then((r) => {
      const ms = now() - profileStart;
      // Only a call that was actually attempted gets a dep:actor sample
      // (no usable caller, or an unparsable payload, means no call).
      if (!r.ok || r.value !== null) {
        profileDep = { dep: "CallerProfile.touch", ms, outcome: r.ok ? "ok" : r.timedOut ? "timeout" : "error" };
        metrics.add({
          name: "dep:actor",
          ms,
          error: !r.ok,
          refused: false,
        });
      }
      logLine("info", "dependency", {
        request_id: requestId,
        trace_id: traceId,
        dep: "CallerProfile.touch",
        outcome: r.ok ? "ok" : r.timedOut ? "timeout" : "error",
        duration_ms: ms,
        actor_ms: ms,
        error: r.ok ? null : r.error ?? (r.timedOut ? "timeout" : errorMessage(r)),
      });
      return r;
    }),
  ]);

  // Degrade bookkeeping.
  const degradedReasons: string[] = [];
  let flags: Flags;
  let flagsSource: FlagSource;
  if (flagsOutcome.ok) {
    flags = flagsOutcome.value.flags;
    flagsSource = flagsOutcome.value.source;
    if (flagsOutcome.value.degraded !== null) {
      degradedReasons.push(`flags_${flagsOutcome.value.degraded}`);
    }
  } else {
    flags = DEFAULT_FLAGS;
    flagsSource = "defaults";
    degradedReasons.push(flagsOutcome.timedOut ? "flags_timeout" : "flags_error");
  }

  let callCount = "1"; // safe default for the greeting
  let knownTracking: string | null = null;
  let knownFirstName: string | null = null;
  let actorMs = 0;
  if (profileOutcome.ok && profileOutcome.value !== null) {
    actorMs = now() - profileStart;
    callCount = String(profileOutcome.value.count);
    knownTracking = profileOutcome.value.last_verified_tracking;
    knownFirstName = profileOutcome.value.last_verified_first_name;
  } else if (profileOutcome.ok) {
    // payload unparsable: no profile to read, not a dependency failure
    actorMs = 0;
  } else {
    actorMs = now() - profileStart;
    degradedReasons.push(profileOutcome.timedOut ? "profile_timeout" : "profile_error");
  }

  const variables: DynamicVariables = {
    caller_known: knownTracking !== null ? "yes" : "no",
    first_name: knownTracking !== null ? (knownFirstName ?? "there") : "there",
    call_count: callCount,
    open_tracking_number: knownTracking ?? "",
    verified: "no", // caller ID is spoofable: never verified from this webhook
    reschedule_enabled: flags.reschedule_enabled ? "yes" : "no",
    escalation_enabled: flags.escalation_enabled ? "yes" : "no",
  };

  const degraded = degradedReasons.length > 0;
  // The span is complete the moment the answer is: settle it here so the one
  // recordSpan RPC is on its way before the response is returned.
  spanWrite?.settle({
    at: start,
    hop: "webhook",
    name: "variables",
    request_id: requestId,
    outcome: degraded ? "degraded" : "ok",
    reason: degraded ? degradedReasons.join(",") : null,
    duration_ms: now() - start,
    deps: [kvDep, profileDep].filter((d): d is NonNullable<typeof d> => d !== null),
  });
  return finish(
    { status: 200, body: { dynamic_variables: variables } },
    {
      conversation_id: payload !== null ? payload.conversationId : null,
      call_control_id: payload !== null ? payload.callControlId : null,
      trace_id: traceId,
      outcome: degraded ? "degraded" : "ok",
      degraded,
      reason: degraded ? degradedReasons.join(",") : null,
      // The flag values exactly as they were sent in dynamic_variables, and
      // where they came from (cache, kv or defaults).
      reschedule_enabled: flags.reschedule_enabled ? "yes" : "no",
      escalation_enabled: flags.escalation_enabled ? "yes" : "no",
      flags_source: flagsSource,
      payload_parsed: payload !== null,
      caller_masked: maskPhone(digits),
      caller_known: knownTracking !== null,
      actor_ms: actorMs,
      kv_ms: now() - flagsStart,
    },
  );
}
