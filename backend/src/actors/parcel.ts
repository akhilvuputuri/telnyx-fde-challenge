// Parcel actor: per-tracking-number state (status, current slot, failed
// verification count, lock). One instance per tracking number; the runtime
// serialises calls, so verify-and-increment is a safe read-modify-write.
//
// State transitions are exported as pure functions over a small storage
// interface so unit tests can exercise them against in-memory fakes (the
// actor class below is a thin wrapper over the same logic).

import { StatefulActor } from "@telnyx/edge-runtime";
import { findSeed } from "../seed.ts";
import type { ParcelSeed, ParcelStatus } from "../seed.ts";
import type { Region } from "../slots.ts";
import { LOCK_MINUTES } from "../slots.ts";

export const PARCEL_STATE_KEY = "state/v2"; // v2: seeds no longer book slots; old deployed states re-seed fresh
export const VERIFY_LOCK_FAILS = 5;

// Minimal storage surface shared by the real actor and test fakes.
export interface KVLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

export interface ParcelState {
  known: boolean; // true when the tracking number is one of the seeds
  tracking_number: string;
  postcode: string; // "" when unknown; never returned to callers
  first_name: string; // "" when unknown
  item: string;
  status: ParcelStatus | "unknown";
  region: Region | null;
  slot_id: string | null; // currently booked slot
  failed_verifications: number;
  locked_until: number; // epoch ms; 0 when not locked
  pending_release_slot_ids: string[]; // old places whose release failed and must be retried
}

export interface ParcelView {
  // everything except postcode (and the failure counts are internal)
  known: boolean;
  tracking_number: string;
  recipient_name: string;
  item: string;
  status: string;
  region: Region | null;
  slot_id: string | null;
  locked_until: number;
  pending_release_slot_ids: string[];
}

function stateFromSeed(seed: ParcelSeed): ParcelState {
  return {
    known: true,
    tracking_number: seed.tracking_number,
    postcode: seed.postcode,
    first_name: seed.first_name,
    item: seed.item,
    status: seed.status,
    region: seed.region,
    slot_id: null, // seeds never book a place; capacity lives only in DeliverySlot
    failed_verifications: 0,
    locked_until: 0,
    pending_release_slot_ids: [],
  };
}

function unknownState(tracking: string): ParcelState {
  return {
    known: false,
    tracking_number: tracking,
    postcode: "",
    first_name: "",
    item: "",
    status: "unknown",
    region: null,
    slot_id: null,
    failed_verifications: 0,
    locked_until: 0,
    pending_release_slot_ids: [],
  };
}

// Load the actor's state, seeding it from the seed table on first use.
export async function loadParcelState(
  storage: KVLike,
  tracking: string,
): Promise<ParcelState> {
  const existing = await storage.get<ParcelState>(PARCEL_STATE_KEY);
  if (existing !== undefined && existing !== null) return existing;
  const seed = findSeed(tracking);
  const state = seed !== null ? stateFromSeed(seed) : unknownState(tracking);
  await storage.put(PARCEL_STATE_KEY, state);
  return state;
}

export function toParcelView(state: ParcelState): ParcelView {
  return {
    known: state.known,
    tracking_number: state.tracking_number,
    recipient_name: state.first_name,
    item: state.item,
    status: state.status,
    region: state.region,
    slot_id: state.slot_id,
    locked_until: state.locked_until,
    pending_release_slot_ids: state.pending_release_slot_ids,
  };
}

export type VerifyOutcomeCode = "yes" | "no" | "locked";

export interface ApplyVerifyResult {
  verified: VerifyOutcomeCode;
  state: ParcelState; // possibly-updated state to persist
  changed: boolean; // whether the state differs from the input
}

// Verify a postcode against the parcel. An unknown tracking number and a
// wrong postcode produce exactly the same outcome ("no"), so callers cannot
// distinguish them. Five consecutive failures lock the parcel for 15
// minutes; once a lock has expired the count starts fresh, so one more
// mistake does not immediately lock again.
export function applyParcelVerify(
  state: ParcelState,
  postcode: string,
  now: number,
): ApplyVerifyResult {
  if (state.locked_until > now) {
    return { verified: "locked", state, changed: false };
  }

  // The lock has lapsed: start over from a clean slate.
  let effective = state;
  if (state.locked_until !== 0 && state.locked_until <= now) {
    effective = { ...state, failed_verifications: 0, locked_until: 0 };
  }

  if (effective.known && effective.postcode === postcode) {
    if (
      effective.failed_verifications === 0 &&
      effective.locked_until === 0 &&
      state === effective
    ) {
      return { verified: "yes", state, changed: false };
    }
    const newState: ParcelState = {
      ...effective,
      failed_verifications: 0,
      locked_until: 0,
    };
    return { verified: "yes", state: newState, changed: true };
  }

  const failures = effective.failed_verifications + 1;
  if (failures >= VERIFY_LOCK_FAILS) {
    const newState: ParcelState = {
      ...effective,
      failed_verifications: failures,
      locked_until: now + LOCK_MINUTES * 60_000,
    };
    return { verified: "locked", state: newState, changed: true };
  }

  const newState: ParcelState = {
    ...effective,
    failed_verifications: failures,
  };
  return { verified: "no", state: newState, changed: true };
}

export interface AssignSlotResult {
  ok: boolean; // false for an unknown/locked parcel
  previous_slot_id: string | null;
}

export function applyAssignSlot(
  state: ParcelState,
  slotId: string,
): { state: ParcelState; result: AssignSlotResult } {
  if (!state.known) {
    return { state, result: { ok: false, previous_slot_id: null } };
  }
  return {
    state: { ...state, slot_id: slotId },
    result: { ok: true, previous_slot_id: state.slot_id },
  };
}

// Remember an old place whose release failed, so a later
// confirm_reschedule / get_parcel_status can retry it.
export function applyAddPendingRelease(
  state: ParcelState,
  slotId: string,
): ParcelState {
  if (!state.known || state.pending_release_slot_ids.includes(slotId)) {
    return state;
  }
  return {
    ...state,
    pending_release_slot_ids: [...state.pending_release_slot_ids, slotId],
  };
}

export function applyClearPendingRelease(
  state: ParcelState,
  slotId: string,
): ParcelState {
  if (!state.pending_release_slot_ids.includes(slotId)) return state;
  return {
    ...state,
    pending_release_slot_ids: state.pending_release_slot_ids.filter(
      (id) => id !== slotId,
    ),
  };
}

export class Parcel extends StatefulActor {
  async ping(): Promise<{ ok: true; actor: "Parcel" }> {
    return { ok: true, actor: "Parcel" };
  }

  async verifyPostcode(
    postcode: string,
    now: number,
  ): Promise<{
    verified: VerifyOutcomeCode;
    locked_until: number;
    first_name: string; // non-empty only when verified
  }> {
    const state = await loadParcelState(this.ctx.storage, this.ctx.id);
    const outcome = applyParcelVerify(state, postcode, now);
    if (outcome.changed) {
      await this.ctx.storage.put(PARCEL_STATE_KEY, outcome.state);
    }
    return {
      verified: outcome.verified,
      locked_until: outcome.state.locked_until,
      first_name: outcome.verified === "yes" ? outcome.state.first_name : "",
    };
  }

  async getView(): Promise<ParcelView> {
    const state = await loadParcelState(this.ctx.storage, this.ctx.id);
    return toParcelView(state);
  }

  async assignSlot(
    slotId: string,
  ): Promise<AssignSlotResult & { view: ParcelView }> {
    const state = await loadParcelState(this.ctx.storage, this.ctx.id);
    const applied = applyAssignSlot(state, slotId);
    if (applied.result.ok) {
      await this.ctx.storage.put(PARCEL_STATE_KEY, applied.state);
    }
    return {
      ...applied.result,
      view: toParcelView(applied.result.ok ? applied.state : state),
    };
  }

  async addPendingRelease(
    slotId: string,
  ): Promise<{ ok: true; pending_release_slot_ids: string[] }> {
    const state = await loadParcelState(this.ctx.storage, this.ctx.id);
    const next = applyAddPendingRelease(state, slotId);
    if (next !== state) {
      await this.ctx.storage.put(PARCEL_STATE_KEY, next);
    }
    return { ok: true, pending_release_slot_ids: next.pending_release_slot_ids };
  }

  async clearPendingRelease(
    slotId: string,
  ): Promise<{ ok: true; pending_release_slot_ids: string[] }> {
    const state = await loadParcelState(this.ctx.storage, this.ctx.id);
    const next = applyClearPendingRelease(state, slotId);
    if (next !== state) {
      await this.ctx.storage.put(PARCEL_STATE_KEY, next);
    }
    return { ok: true, pending_release_slot_ids: next.pending_release_slot_ids };
  }
}
