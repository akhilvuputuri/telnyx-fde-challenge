// Dependency surface for the hotline. Production wires this to the Edge
// bindings (actors + KV); unit tests wire it to in-memory fakes that share
// the actors' pure logic. Everything downstream (tools, webhook) depends
// only on these interfaces, so no test touches a real binding.

import { FLAGS_KV_KEY, FlagsService } from "./flags.ts";
import type { ParcelView, VerifyOutcomeCode } from "./actors/parcel.ts";
import type { HoldResult, ConfirmResult } from "./actors/deliverySlot.ts";
import type { ProfileSnapshot } from "./actors/callerProfile.ts";
import type { TraceSpan } from "./actors/callSession.ts";
import type { MetricsClient } from "./metrics.ts";

export interface ParcelClient {
  ping(): Promise<{ ok: true; actor: "Parcel" }>;
  verifyPostcode(
    postcode: string,
    now: number,
  ): Promise<{ verified: VerifyOutcomeCode; locked_until: number; first_name: string }>;
  getView(): Promise<ParcelView>;
  assignSlot(slotId: string): Promise<{
    ok: boolean;
    previous_slot_id: string | null;
    view: ParcelView;
  }>;
  addPendingRelease(slotId: string): Promise<{ ok: true; pending_release_slot_ids: string[] }>;
  clearPendingRelease(slotId: string): Promise<{ ok: true; pending_release_slot_ids: string[] }>;
}

export interface SlotClient {
  hold(tracking: string, now: number): Promise<HoldResult & { places_left: number }>;
  confirm(tracking: string, now: number): Promise<ConfirmResult>;
  release(tracking: string): Promise<{ released: boolean }>;
  placesLeft(now: number): Promise<number>;
}

export interface ProfileClient {
  touch(now: number): Promise<ProfileSnapshot>;
  linkVerifiedParcel(tracking: string, firstName: string): Promise<{ recorded: true }>;
}

export interface SessionClient {
  recordVerifiedParcel(tracking: string, now: number): Promise<{ recorded: true }>;
  isVerifiedForParcel(tracking: string): Promise<boolean>;
  // Creates the ticket when this conversation has none and stores the
  // pending case file (spec 26 outbox) in the same write; repeating the
  // call returns the same id and never rewrites a stored file.
  ensureTicket(
    now: number,
    caseFile: { reason: string; summary: string; trace_url: string },
  ): Promise<{ ticket_id: string; created: boolean }>;
  // One span per hop, rebuilt from a whitelist inside the actor (spec 25).
  recordSpan(span: TraceSpan): Promise<{ recorded: true }>;
  // Read-only: the webhook sends this first, in parallel with its lookups,
  // so the shared actor is warm before the first tools/call of a live call.
  trace(): Promise<TraceSpan[] | null>;
}

export interface HotlineDeps {
  now(): number;
  flags: FlagsService;
  parcel(tracking: string): ParcelClient;
  slot(slotId: string): SlotClient;
  profile(digits: string): ProfileClient;
  session(conversationId: string): SessionClient;
  // The single "global" Metrics actor instance (spec 16).
  metrics: MetricsClient;
}

// One FlagsService per container: the 60 s cache is in-memory by design.
let flagsService: FlagsService | null = null;

export function makeDeps(env: Env): HotlineDeps {
  if (flagsService === null) {
    flagsService = new FlagsService({
      read: () => env.FLAGS.get(FLAGS_KV_KEY),
    });
  }
  return {
    now: () => Date.now(),
    flags: flagsService,
    parcel: (tracking: string) =>
      env.PARCEL.idFromName(tracking) as unknown as ParcelClient,
    slot: (slotId: string) =>
      env.DELIVERY_SLOT.idFromName(slotId) as unknown as SlotClient,
    profile: (digits: string) =>
      env.CALLER_PROFILE.idFromName(digits) as unknown as ProfileClient,
    session: (conversationId: string) =>
      env.CALL_SESSION.idFromName(conversationId) as unknown as SessionClient,
    metrics: env.METRICS.idFromName("global") as unknown as MetricsClient,
  };
}
