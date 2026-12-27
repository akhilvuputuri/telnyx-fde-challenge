// The hotline's six MCP tools. Every tool result is data for one JSON text
// block: a short voice-friendly `say` sentence plus fields. Expected
// failures return ok:false with a `reason` code and a `say`, never a
// protocol error.
//
// Tools 2-5 independently check on the server that the CALL_SESSION actor
// for this conversation is verified for that parcel; the model's word is
// never trusted.

import type { HotlineDeps } from "./deps.ts";
import type { ParcelClient, SessionClient, SlotClient } from "./deps.ts";
import type { ParcelView } from "./actors/parcel.ts";
import type { SpanDep } from "./actors/callSession.ts";
import type { SlotInfo, Region } from "./slots.ts";
import { parseSlotId, upcomingSlots } from "./slots.ts";
import { reschedulableStatus, statusPhrase } from "./seed.ts";
import type { ParcelStatus } from "./seed.ts";
import { callerPhone } from "./util.ts";
import { traceUrlFor } from "./casefiles.ts";
import { logLine, errorMessage } from "./log.ts";
import { FLAGS_TOOL_BUDGET_MS } from "./flags.ts";
import type { FlagsResult } from "./flags.ts";
import type { MetricsRecorder } from "./metrics.ts";

export const TOOL_COUNT = 6;

export interface ToolArgs {
  [key: string]: unknown;
}

export interface ToolResult {
  ok: boolean;
  say: string;
  reason?: string;
  [key: string]: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

// Per-request context threaded through every tool call.
export interface ToolContext {
  requestId: string;
  conversationId: string | null; // params._meta.telnyx_conversation_id
  callControlId: string | null;
  endUserTarget: string | null; // params._meta.telnyx_end_user_target (phone)
  deps: HotlineDeps;
  // Metric samples accumulated during the request; flushed by the single
  // Metrics actor call the HTTP layer makes after the response is ready.
  metrics: MetricsRecorder;
  // Timings accumulated for the summary tool_call log line.
  actorMs: number;
  kvMs: number;
  // Spec 25: every dependency call inside the tool records one entry here
  // ({dep, ms, outcome}); the tools/call span carries them as its deps.
  depSpans: SpanDep[];
  // Spec 23: the flags read started once per tools/call, before any tool
  // logic; the flag gates await this same read, so a slow KV read overlaps
  // the verification and parcel lookups instead of queueing behind them.
  // Tools that never touch the flags never wait for it. Null when the read
  // could not serve a trustworthy value (the gates then refuse, fail-closed).
  flagsPromise?: Promise<FlagsResult | null>;
  // When the shared read started (deps.now()).
  flagsStartMs?: number;
  // How long the read itself took, recorded in callTool when the read
  // settles — resolved or rejected — so the dep:kv metric, its log line and
  // kvMs report the read, not however long the gate happened to wait for it
  // after other lookups (a cached instant read must not be billed for the
  // parcel lookup it overlapped).
  flagsMs?: number;
}

function traceOf(ctx: ToolContext): string | null {
  return ctx.conversationId ?? ctx.callControlId;
}

// ---- input normalisation -------------------------------------------------

// Numbers arrive in words. Digit words are matched as whole words only —
// "o"/"oh" never match inside another word — any case, mixed with digits
// and separators.
const DIGIT_WORDS: Record<string, string> = {
  zero: "0",
  oh: "0",
  o: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

// Spoken forms of the tracking prefix: "em pee one zero zero two" -> "MP1002".
const TRACKING_LETTER_WORDS: Record<string, string> = {
  m: "M",
  em: "M",
  p: "P",
  pee: "P",
  mp: "MP",
  empee: "MP",
};

type SpokenToken = { letters: string } | { digits: string };

// Lowercase and split into letter-runs and digit-runs; runs keep their
// insides ("mp1001" -> ["mp", "1001"]), separators vanish ("52 97 76" ->
// ["52", "97", "76"]).
function spokenTokens(input: string): SpokenToken[] {
  const out: SpokenToken[] = [];
  for (const m of input.toLowerCase().match(/[a-z]+|\d+/g) ?? []) {
    out.push(/[a-z]/.test(m) ? { letters: m } : { digits: m });
  }
  return out;
}

// Expand spoken words into characters: digit words ("five" -> "5") and
// "double"/"triple" before exactly one digit or digit word ("double
// seven" -> "77", "triple 0" -> "000"). `letterWords` maps spoken letters to
// their written form (only the tracking-prefix letters). Any word outside
// the accepted lists makes the whole input null — never a partial number.
function spokenChars(input: string, letterWords: Record<string, string>): string | null {
  const tokens = spokenTokens(input);
  let out = "";
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if ("digits" in token) {
      out += token.digits;
      continue;
    }
    const word = token.letters;
    const asDigit = DIGIT_WORDS[word];
    if (asDigit !== undefined) {
      out += asDigit;
      continue;
    }
    if (word === "double" || word === "triple") {
      const next = tokens[i + 1];
      const nextDigit =
        next === undefined
          ? null
          : "digits" in next
            ? next.digits.length === 1
              ? next.digits
              : null
            : (DIGIT_WORDS[next.letters] ?? null);
      if (nextDigit === null) return null; // "double" with no single digit after it
      out += nextDigit.repeat(word === "double" ? 2 : 3);
      i += 1;
      continue;
    }
    const asLetters = letterWords[word];
    if (asLetters !== undefined) {
      out += asLetters;
      continue;
    }
    return null; // unknown word: never a partial number
  }
  return out;
}

// "m p one zero zero two" -> "MP1002"; "em pee 1 double 0 2" -> "MP1002";
// bare digits get the MP prefix.
export function normalizeTracking(input: string): string | null {
  const spoken = spokenChars(input, TRACKING_LETTER_WORDS);
  if (spoken === null) return null;
  const withPrefix = /^\d+$/.test(spoken) ? `MP${spoken}` : spoken;
  return /^MP\d{4}$/.test(withPrefix) ? withPrefix : null;
}

// "five two nine double seven six" -> "529776"; "52 97 76" -> "529776"
// (6-digit postcode). Letter words that are not number words are unusable.
export function normalizePostcode(input: string): string | null {
  const spoken = spokenChars(input, {});
  return spoken !== null && /^\d{6}$/.test(spoken) ? spoken : null;
}

function argString(args: ToolArgs, key: string): string | null {
  const value = args[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

// ---- dependency-call logging ----------------------------------------------

async function timedActor<T>(
  ctx: ToolContext,
  dep: string,
  call: () => Promise<T>,
): Promise<T | null> {
  const start = ctx.deps.now();
  try {
    const value = await call();
    const ms = ctx.deps.now() - start;
    ctx.actorMs += ms;
    ctx.depSpans.push({ dep, ms, outcome: "ok" });
    ctx.metrics.add({ name: "dep:actor", ms, error: false, refused: false });
    logLine("info", "dependency", {
      request_id: ctx.requestId,
      trace_id: traceOf(ctx),
      dep,
      outcome: "ok",
      duration_ms: ms,
      actor_ms: ms,
    });
    return value;
  } catch (err) {
    const ms = ctx.deps.now() - start;
    ctx.actorMs += ms;
    ctx.depSpans.push({ dep, ms, outcome: "error" });
    ctx.metrics.add({ name: "dep:actor", ms, error: true, refused: false });
    logLine("error", "dependency", {
      request_id: ctx.requestId,
      trace_id: traceOf(ctx),
      dep,
      outcome: "error",
      duration_ms: ms,
      actor_ms: ms,
      error: errorMessage(err),
    });
    return null;
  }
}

interface FlagsRef {
  reschedule_enabled: boolean;
  escalation_enabled: boolean;
}

async function flagsFor(ctx: ToolContext): Promise<FlagsRef | null> {
  // The read's own duration was recorded where the read settles (callTool),
  // so dep:kv reports the read itself — not however long this gate happened
  // to wait for it after the other lookups.
  const start = ctx.flagsStartMs ?? ctx.deps.now();
  try {
    const result = await (ctx.flagsPromise ??
      ctx.deps.flags.getRequired(FLAGS_TOOL_BUDGET_MS));
    const ms = ctx.flagsMs ?? ctx.deps.now() - start;
    if (result === null) {
      throw new Error("flags unreadable within budget");
    }
    ctx.kvMs += ms;
    ctx.depSpans.push({ dep: "kv.flags", ms, outcome: "ok" });
    ctx.metrics.add({ name: "dep:kv", ms, error: false, refused: false });
    logLine("info", "dependency", {
      request_id: ctx.requestId,
      trace_id: traceOf(ctx),
      dep: "kv.flags",
      outcome: "ok",
      duration_ms: ms,
      kv_ms: ms,
    });
    return result.flags;
  } catch (err) {
    const ms = ctx.flagsMs ?? ctx.deps.now() - start;
    ctx.kvMs += ms;
    ctx.depSpans.push({ dep: "kv.flags", ms, outcome: "error" });
    ctx.metrics.add({ name: "dep:kv", ms, error: true, refused: false });
    logLine("error", "dependency", {
      request_id: ctx.requestId,
      trace_id: traceOf(ctx),
      dep: "kv.flags",
      outcome: "error",
      duration_ms: ms,
      kv_ms: ms,
      error: errorMessage(err),
    });
    return null;
  }
}

// ---- shared flow guards ----------------------------------------------------

const GENERIC_FAILURE_SAY =
  "I'm sorry, I'm having a little trouble right now. Please try again in a moment.";

const NO_CONVERSATION_SAY = "I'm sorry, I can't do that on this line.";

const NEED_TRACKING_SAY = "I need a tracking number for that.";

const NOT_VERIFIED_SAY =
  "For your security, please verify with the tracking number and postcode first.";

const UNKNOWN_PARCEL_SAY =
  "I'm sorry, we have no parcel with that tracking number.";

const INVALID_TRACKING_SAY =
  "Sorry, that doesn't look like a Merlion Parcel tracking number. It starts with M P, then four digits.";

const NOT_RESCHEDULABLE_SAY: Record<string, string> = {
  delivered: "This parcel has already been delivered, so it can't be rescheduled.",
  out_for_delivery: "This parcel is already out for delivery, so it can't be rescheduled.",
};

// Discriminated outcome of the common gate pipeline (session, optional
// flags, parcel lookup) shared by tools 2-5.
type ViewOutcome =
  | { failed: ToolResult }
  | {
      view: ParcelView;
      tracking: string;
      parcel: ParcelClient;
    };

async function verifiedParcel(
  ctx: ToolContext,
  trackingInput: string | null,
  opts: { flags: "reschedule" | "none" },
): Promise<ViewOutcome> {
  if (trackingInput === null) {
    return {
      failed: { ok: false, reason: "invalid_input", say: NEED_TRACKING_SAY },
    };
  }
  const tracking = normalizeTracking(trackingInput);
  if (tracking === null) {
    return {
      failed: { ok: false, reason: "invalid_input", say: INVALID_TRACKING_SAY },
    };
  }
  const parcel = ctx.deps.parcel(tracking);

  if (ctx.conversationId === null) {
    return {
      failed: { ok: false, reason: "no_conversation", say: NO_CONVERSATION_SAY },
    };
  }
  const session: SessionClient = ctx.deps.session(ctx.conversationId);
  const verified = await timedActor(ctx, "CallSession.isVerifiedForParcel", () =>
    session.isVerifiedForParcel(tracking),
  );
  if (verified === null) {
    return { failed: { ok: false, reason: "internal_error", say: GENERIC_FAILURE_SAY } };
  }
  if (!verified) {
    return {
      failed: { ok: false, reason: "not_verified", say: NOT_VERIFIED_SAY },
    };
  }

  if (opts.flags === "reschedule") {
    const flags = await flagsFor(ctx);
    if (flags === null) {
      return { failed: { ok: false, reason: "flags_unavailable", say: GENERIC_FAILURE_SAY } };
    }
    if (!flags.reschedule_enabled) {
      return {
        failed: {
          ok: false,
          reason: "reschedule_disabled",
          tracking_number: tracking,
          say: "I'm sorry, rescheduling is temporarily unavailable.",
        },
      };
    }
  }

  const view = await timedActor(ctx, "Parcel.getView", () => parcel.getView());
  if (view === null) {
    return { failed: { ok: false, reason: "internal_error", say: GENERIC_FAILURE_SAY } };
  }
  if (!view.known) {
    return {
      failed: {
        ok: false,
        reason: "unknown_parcel",
        tracking_number: tracking,
        say: UNKNOWN_PARCEL_SAY,
      },
    };
  }
  return { view, tracking, parcel };
}

// The not_reschedulable gate shared by tools 3-5 (after verifiedParcel).
async function reschedulableParcel(
  ctx: ToolContext,
  trackingInput: string | null,
): Promise<ViewOutcome> {
  const outcome = await verifiedParcel(ctx, trackingInput, { flags: "none" });
  if ("failed" in outcome) return outcome;
  const status = outcome.view.status as ParcelStatus;
  if (!reschedulableStatus(status)) {
    return {
      failed: {
        ok: false,
        reason: "not_reschedulable",
        tracking_number: outcome.tracking,
        status,
        say:
          NOT_RESCHEDULABLE_SAY[status] ??
          "I'm sorry, this parcel can no longer be rescheduled.",
      },
    };
  }
  return outcome;
}

// The reschedule flag gate shared by tools 3-5 (after verification and the
// parcel's reschedulable check): unreadable flags refuse, and a switched-off
// flag refuses every rescheduling tool. Returns null when the gate passes.
async function rescheduleGate(
  ctx: ToolContext,
  tracking: string,
): Promise<ToolResult | null> {
  const flags = await flagsFor(ctx);
  if (flags === null) {
    return { ok: false, reason: "flags_unavailable", say: GENERIC_FAILURE_SAY };
  }
  if (!flags.reschedule_enabled) {
    return {
      ok: false,
      reason: "reschedule_disabled",
      tracking_number: tracking,
      say: "I'm sorry, rescheduling is temporarily unavailable.",
    };
  }
  return null;
}

type SlotCheck =
  | { slot: SlotInfo }
  | { problem: ToolResult };

// The slot argument must be one of the windows we actually offer for the
// parcel's region right now (well-formed but unoffered ids — Sundays,
// months away, already started, other regions — are all invalid_slot).
function checkSlotArgument(
  slotInput: string | null,
  tracking: string,
  region: Region | null,
  now: number,
): SlotCheck {
  if (slotInput === null) {
    return {
      problem: {
        ok: false,
        reason: "invalid_input",
        say: "Which delivery window would you like?",
      },
    };
  }
  const info =
    region !== null
      ? (upcomingSlots(now, region).find((s) => s.slot_id === slotInput) ?? null)
      : null;
  if (info === null) {
    return {
      problem: {
        ok: false,
        reason: "invalid_slot",
        tracking_number: tracking,
        say: "I'm sorry, I don't recognise that delivery window.",
      },
    };
  }
  return { slot: info };
}

// ---- the tools ---------------------------------------------------------------

async function toolVerifyCaller(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const trackingInput = argString(args, "tracking_number");
  const postcodeInput = argString(args, "postcode");
  if (trackingInput === null || postcodeInput === null) {
    return {
      ok: false,
      reason: "invalid_input",
      say: "I need both a tracking number and the delivery postcode to verify you.",
    };
  }
  const tracking = normalizeTracking(trackingInput);
  if (tracking === null) {
    return { ok: false, reason: "invalid_input", say: INVALID_TRACKING_SAY };
  }
  const parcel = ctx.deps.parcel(tracking);
  const postcode = normalizePostcode(postcodeInput);
  if (postcode === null) {
    return {
      ok: false,
      reason: "invalid_input",
      say: "Sorry, the postcode should be six digits.",
    };
  }

  const now = ctx.deps.now();
  const verified = await timedActor(ctx, "Parcel.verifyPostcode", () =>
    parcel.verifyPostcode(postcode, now),
  );
  if (verified === null) {
    return { ok: false, reason: "internal_error", say: GENERIC_FAILURE_SAY };
  }

  if (verified.verified === "locked") {
    const minutesLeft = Math.max(
      1,
      Math.ceil((verified.locked_until - now) / 60_000),
    );
    return {
      ok: true,
      verified: "locked",
      tracking_number: tracking,
      locked_for_minutes: minutesLeft,
      say: `For security, this parcel is locked after too many attempts. Please call back in about ${minutesLeft} minutes.`,
    };
  }

  if (verified.verified === "no") {
    // Identical reply for an unknown parcel and a wrong postcode.
    return {
      ok: true,
      verified: "no",
      tracking_number: tracking,
      say:
        "I'm sorry, that doesn't match our records. Could you check the tracking number and postcode and try again?",
    };
  }

  if (ctx.conversationId === null) {
    // No conversation to record the verification in: every later tool
    // would refuse, so "verified" must not be reported.
    return { ok: false, reason: "no_conversation", say: NO_CONVERSATION_SAY };
  }
  const session = ctx.deps.session(ctx.conversationId);
  const record = await timedActor(ctx, "CallSession.recordVerifiedParcel", () =>
    session.recordVerifiedParcel(tracking, now),
  );
  if (record === null) {
    return { ok: false, reason: "internal_error", say: GENERIC_FAILURE_SAY };
  }
  const name = verified.first_name;

  // Best-effort greeting link (profile data never authorises anything):
  // remember the parcel for this phone when Telnyx says who is calling,
  // skip silently when it does not.
  let linkedToCaller = false;
  if (ctx.endUserTarget !== null) {
    const digits = callerPhone(ctx.endUserTarget);
    if (digits !== "") {
      const linked = await timedActor(ctx, "CallerProfile.linkVerifiedParcel", () =>
        ctx.deps.profile(digits).linkVerifiedParcel(tracking, name),
      );
      linkedToCaller = linked !== null;
    }
  }

  return {
    ok: true,
    verified: "yes",
    tracking_number: tracking,
    first_name: name,
    linked_to_caller: linkedToCaller,
    say: `Thank you ${name}. I've verified you for parcel ${tracking}.`,
  };
}

// Retry places whose release failed earlier; clear each one that succeeds.
async function retryPendingReleases(
  ctx: ToolContext,
  parcel: ParcelClient,
  tracking: string,
  pending: string[],
): Promise<void> {
  for (const slotId of pending) {
    const released = await timedActor(ctx, "DeliverySlot.release", () =>
      ctx.deps.slot(slotId).release(tracking),
    );
    if (released !== null) {
      await timedActor(ctx, "Parcel.clearPendingRelease", () =>
        parcel.clearPendingRelease(slotId),
      );
    }
  }
}

async function toolGetParcelStatus(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const outcome = await verifiedParcel(ctx, argString(args, "tracking_number"), {
    flags: "none",
  });
  if ("failed" in outcome) return outcome.failed;
  await retryPendingReleases(
    ctx,
    outcome.parcel,
    outcome.tracking,
    outcome.view.pending_release_slot_ids,
  );

  const { view, tracking } = outcome;
  const status = view.status as ParcelStatus;
  const slotInfo = view.slot_id !== null ? parseSlotId(view.slot_id) : null;
  const say =
    `Parcel ${tracking} for ${view.recipient_name}, a ${view.item}, is ${statusPhrase(status)}.` +
    (slotInfo !== null
      ? ` It's currently scheduled for ${slotInfo.label}.`
      : " It's not scheduled for a delivery window yet.");
  return {
    ok: true,
    tracking_number: tracking,
    recipient_name: view.recipient_name,
    item: view.item,
    status: view.status,
    region: view.region,
    current_slot_id: view.slot_id,
    current_slot_label: slotInfo !== null ? slotInfo.label : null,
    say,
  };
}

async function toolListDeliverySlots(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const outcome = await reschedulableParcel(ctx, argString(args, "tracking_number"));
  if ("failed" in outcome) return outcome.failed;

  // Tool 3 refuses when rescheduling is switched off, like tools 4-5.
  const gate = await rescheduleGate(ctx, outcome.tracking);
  if (gate !== null) return gate;

  const { view, tracking } = outcome;
  const now = ctx.deps.now();
  const currentInfo = view.slot_id !== null ? parseSlotId(view.slot_id) : null;
  const currentLabel = currentInfo !== null ? currentInfo.label : null;

  // Never offer the window the parcel is already booked in (found live: a
  // caller was offered the window they already had); the caller can keep it
  // (hold/confirm stay idempotent) and up to three OTHER windows are offered.
  const candidates =
    view.region !== null
      ? upcomingSlots(now, view.region).filter((s) => s.slot_id !== view.slot_id)
      : [];

  // Every candidate window is queried in parallel — a cold slot actor
  // costs ~600 ms, so asking one by one would stretch the first listing
  // to several seconds.
  const lefts = await Promise.all(
    candidates.map((info) =>
      timedActor(ctx, "DeliverySlot.placesLeft", () =>
        ctx.deps.slot(info.slot_id).placesLeft(now),
      ).then((left) => ({ info, left })),
    ),
  );

  const slots: { slot_id: string; label: string; places_left: number }[] = [];
  for (const { info, left } of lefts) {
    if (slots.length >= 3) break;
    if (left === null) continue; // skip unreachable slot actor
    if (left > 0) {
      slots.push({ slot_id: info.slot_id, label: info.label, places_left: left });
    }
  }

  if (slots.length === 0) {
    return {
      ok: true,
      tracking_number: tracking,
      slots: [],
      current_slot_label: currentLabel,
      say: currentLabel !== null
        ? `You're already booked for ${currentLabel}. I'm sorry, there are no other delivery windows with places left right now.`
        : "I'm sorry, there are no delivery windows with places left right now.",
    };
  }

  const labels = slots.map((s) => s.label).join("; ");
  return {
    ok: true,
    tracking_number: tracking,
    slots,
    current_slot_label: currentLabel,
    say:
      (currentLabel !== null
        ? `You're already booked for ${currentLabel}. `
        : "") +
      `I have these ${currentLabel !== null ? "other " : ""}delivery windows: ${labels}.`,
  };
}

async function toolHoldSlot(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const outcome = await reschedulableParcel(ctx, argString(args, "tracking_number"));
  if ("failed" in outcome) return outcome.failed;

  // Tools 4-5 refuse when rescheduling is switched off (shared with tool 3).
  const gate = await rescheduleGate(ctx, outcome.tracking);
  if (gate !== null) return gate;

  const now = ctx.deps.now();
  const slotCheck = checkSlotArgument(
    argString(args, "slot_id"),
    outcome.tracking,
    outcome.view.region,
    now,
  );
  if ("problem" in slotCheck) return slotCheck.problem;
  const info = slotCheck.slot;

  const slot: SlotClient = ctx.deps.slot(info.slot_id);
  const held = await timedActor(ctx, "DeliverySlot.hold", () =>
    slot.hold(outcome.tracking, now),
  );
  if (held === null) {
    return { ok: false, reason: "internal_error", say: GENERIC_FAILURE_SAY };
  }
  if (!held.ok) {
    return {
      ok: false,
      reason: "full",
      tracking_number: outcome.tracking,
      slot_id: info.slot_id,
      say: "I'm sorry, that window has just filled up.",
    };
  }
  if (held.already_booked) {
    return {
      ok: true,
      already_booked: true,
      tracking_number: outcome.tracking,
      slot_id: info.slot_id,
      label: info.label,
      say: `Your parcel is already booked for the ${info.label} window.`,
    };
  }
  return {
    ok: true,
    tracking_number: outcome.tracking,
    slot_id: info.slot_id,
    label: info.label,
    held_seconds: 180,
    say: `I've put a three-minute hold on the ${info.label} window for you.`,
  };
}

async function toolConfirmReschedule(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  const outcome = await reschedulableParcel(ctx, argString(args, "tracking_number"));
  if ("failed" in outcome) return outcome.failed;

  const gate = await rescheduleGate(ctx, outcome.tracking);
  if (gate !== null) return gate;

  const now = ctx.deps.now();
  const slotCheck = checkSlotArgument(
    argString(args, "slot_id"),
    outcome.tracking,
    outcome.view.region,
    now,
  );
  if ("problem" in slotCheck) return slotCheck.problem;
  const info = slotCheck.slot;

  const { tracking, parcel, view } = outcome;

  // A place from an earlier failed release is retried on every confirm.
  await retryPendingReleases(
    ctx,
    parcel,
    tracking,
    view.pending_release_slot_ids,
  );

  // Idempotency, layer 1: the parcel is already booked into this slot.
  if (view.slot_id === info.slot_id) {
    return {
      ok: true,
      idempotent: true,
      tracking_number: tracking,
      slot_id: info.slot_id,
      label: info.label,
      say: `Your parcel is already scheduled for ${info.label}.`,
    };
  }

  const slot: SlotClient = ctx.deps.slot(info.slot_id);
  const confirmed = await timedActor(ctx, "DeliverySlot.confirm", () =>
    slot.confirm(tracking, now),
  );
  if (confirmed === null) {
    return { ok: false, reason: "internal_error", say: GENERIC_FAILURE_SAY };
  }
  if (!confirmed.ok) {
    // Idempotency, layer 2, also lives inside the slot actor's bookings; we
    // only reach here when this parcel has no live hold and no booking.
    return {
      ok: false,
      reason: confirmed.reason === "hold_expired" ? "hold_expired" : "no_hold",
      tracking_number: tracking,
      slot_id: info.slot_id,
      say: "I'm sorry, that hold has expired. Please choose a window again.",
    };
  }

  const assigned = await timedActor(ctx, "Parcel.assignSlot", () =>
    parcel.assignSlot(info.slot_id),
  );
  if (assigned === null || !assigned.ok) {
    return { ok: false, reason: "internal_error", say: GENERIC_FAILURE_SAY };
  }

  // Free the parcel's previous place (its old slot). When the release
  // fails, keep it pending on the parcel so the next confirm or status
  // call retries it instead of leaking the place forever.
  const previousSlotId = assigned.previous_slot_id;
  if (previousSlotId !== null && previousSlotId !== info.slot_id) {
    const released = await timedActor(ctx, "DeliverySlot.release", () =>
      ctx.deps.slot(previousSlotId).release(tracking),
    );
    if (released === null) {
      await timedActor(ctx, "Parcel.addPendingRelease", () =>
        parcel.addPendingRelease(previousSlotId),
      );
      logLine("error", "release_pending", {
        request_id: ctx.requestId,
        trace_id: traceOf(ctx),
        tracking_number: tracking,
        slot_id: previousSlotId,
        outcome: "pending",
        duration_ms: 0,
      });
    }
  }

  return {
    ok: true,
    tracking_number: tracking,
    slot_id: info.slot_id,
    label: info.label,
    previous_slot_id: previousSlotId,
    say: `All set — your parcel is now scheduled for ${info.label}.`,
  };
}

async function toolCreateEscalationTicket(ctx: ToolContext, args: ToolArgs): Promise<ToolResult> {
  if (ctx.conversationId === null) {
    return { ok: false, reason: "no_conversation", say: NO_CONVERSATION_SAY };
  }
  const reason = argString(args, "reason");
  const summary = argString(args, "summary");
  if (reason === null || summary === null) {
    return {
      ok: false,
      reason: "invalid_input",
      say: "Could you tell me briefly what's gone wrong so I can log it?",
    };
  }

  const flags = await flagsFor(ctx);
  if (flags === null) {
    return { ok: false, reason: "flags_unavailable", say: GENERIC_FAILURE_SAY };
  }
  if (!flags.escalation_enabled) {
    return {
      ok: false,
      reason: "escalation_disabled",
      say: "I'm sorry, we can't create tickets right now.",
    };
  }

  const conversationId: string = ctx.conversationId;
  const session = ctx.deps.session(conversationId);
  const ticket = await timedActor(ctx, "CallSession.ensureTicket", () =>
    session.ensureTicket(ctx.deps.now(), {
      reason,
      summary,
      // The trace URL for the colleague who picks the ticket up: the
      // parcel-trace reference for this conversation.
      trace_url: traceUrlFor(conversationId),
    }),
  );
  if (ticket === null) {
    return { ok: false, reason: "internal_error", say: GENERIC_FAILURE_SAY };
  }
  return {
    ok: true,
    ticket_id: ticket.ticket_id,
    created: ticket.created,
    escalation_reason: reason,
    summary,
    say: `I've created ticket ${ticket.ticket_id}; a colleague will follow up on this right away.`,
  };
}

// ---- registry ---------------------------------------------------------------

export function listTools(): ToolDefinition[] {
  return [
    {
      name: "verify_caller",
      description:
        "Verify the caller with a tracking number (MP plus four digits) and the six-digit delivery postcode. " +
        "Verified can be yes, no (wrong or unknown details — the reply is the same either way), or locked after five failed attempts.",
      inputSchema: {
        type: "object",
        properties: {
          tracking_number: {
            type: "string",
            description: "Tracking number as spoken, e.g. 'm p 1 0 0 1' or 'MP 1001'.",
          },
          postcode: {
            type: "string",
            description: "Six-digit delivery postcode as spoken, e.g. '52 01 23'.",
          },
        },
        required: ["tracking_number", "postcode"],
      },
    },
    {
      name: "get_parcel_status",
      description:
        "Get the current status and scheduled window of the verified parcel.",
      inputSchema: {
        type: "object",
        properties: {
          tracking_number: { type: "string", description: "Tracking number, e.g. MP1001." },
        },
        required: ["tracking_number"],
      },
    },
    {
      name: "list_delivery_slots",
      description:
        "List up to three upcoming delivery windows with places left, for the verified parcel's region. The window the parcel currently occupies is never among them; when one is booked, the result has its current_slot_label.",
      inputSchema: {
        type: "object",
        properties: {
          tracking_number: { type: "string", description: "Tracking number, e.g. MP1001." },
        },
        required: ["tracking_number"],
      },
    },
    {
      name: "hold_slot",
      description:
        "Place a three-minute hold on one delivery window for the verified parcel. Use a slot_id from list_delivery_slots.",
      inputSchema: {
        type: "object",
        properties: {
          tracking_number: { type: "string", description: "Tracking number, e.g. MP1001." },
          slot_id: { type: "string", description: "Slot id, e.g. 2026-12-28_am_east." },
        },
        required: ["tracking_number", "slot_id"],
      },
    },
    {
      name: "confirm_reschedule",
      description:
        "Confirm the hold on a delivery window and reschedule the parcel into it. Repeat calls are safe: confirming twice never takes a second place.",
      inputSchema: {
        type: "object",
        properties: {
          tracking_number: { type: "string", description: "Tracking number, e.g. MP1001." },
          slot_id: { type: "string", description: "Slot id, e.g. 2026-12-28_am_east." },
        },
        required: ["tracking_number", "slot_id"],
      },
    },
    {
      name: "create_escalation_ticket",
      description:
        "Create a ticket to escalate to a human colleague. One ticket per call; asking again returns the same ticket id.",
      inputSchema: {
        type: "object",
        properties: {
          reason: {
            type: "string",
            description: "Short reason for the escalation, e.g. 'parcel delayed twice'.",
          },
          summary: {
            type: "string",
            description: "One-sentence summary of the caller's problem.",
          },
        },
        required: ["reason", "summary"],
      },
    },
  ];
}

export async function callTool(ctx: ToolContext, name: string, args: ToolArgs): Promise<ToolResult> {
  // Spec 23: start the flags read once per tools/call, without waiting for
  // it; the gates below await this same read. A tool that does not need
  // flags neither waits for it nor fails because of it. The recorder below
  // marks the read handled (a rejection can never surface as an unhandled
  // rejection) and records the read's own duration when it settles —
  // resolved or rejected — for the dep:kv metric, its log line and kvMs.
  ctx.flagsStartMs = ctx.deps.now();
  const startedAt = ctx.flagsStartMs;
  const flagsRead = ctx.deps.flags.getRequired(FLAGS_TOOL_BUDGET_MS);
  void flagsRead.then(
    (value: FlagsResult | null) => {
      ctx.flagsMs = ctx.deps.now() - startedAt;
      return value;
    },
    () => {
      ctx.flagsMs = ctx.deps.now() - startedAt;
    },
  );
  ctx.flagsPromise = flagsRead;
  switch (name) {
    case "verify_caller":
      return toolVerifyCaller(ctx, args);
    case "get_parcel_status":
      return toolGetParcelStatus(ctx, args);
    case "list_delivery_slots":
      return toolListDeliverySlots(ctx, args);
    case "hold_slot":
      return toolHoldSlot(ctx, args);
    case "confirm_reschedule":
      return toolConfirmReschedule(ctx, args);
    case "create_escalation_ticket":
      return toolCreateEscalationTicket(ctx, args);
    default:
      return { ok: false, reason: "unknown_tool", say: "I'm sorry, I can't do that." };
  }
}
