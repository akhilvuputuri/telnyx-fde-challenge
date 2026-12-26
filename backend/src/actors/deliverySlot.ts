// DeliverySlot actor: capacity and holds for one slot id (e.g.
// 2026-12-28_am_east). Holds and bookings each take one of the slot's
// places; the platform serialises calls per actor instance, so two callers
// can never take the last place at the same time.
//
// An alarm (scheduled when holds are created) releases expired holds; reads
// and writes also ignore expired holds, because alarms can be late.

import { StatefulActor } from "@telnyx/edge-runtime";
import type { AlarmInfo } from "@telnyx/edge-runtime";
import { HOLD_MS, SLOT_CAPACITY } from "../slots.ts";
import { logLine } from "../log.ts";
import type { KVLike } from "./parcel.ts";

export const SLOT_STATE_KEY = "state";

export interface SlotState {
  slot_id: string;
  holds: Record<string, number>; // tracking number -> expiry (epoch ms)
  bookings: string[]; // tracking numbers with a booked place
}

export function emptySlotState(slotId: string): SlotState {
  return { slot_id: slotId, holds: {}, bookings: [] };
}

export function purgeExpiredHolds(
  state: SlotState,
  now: number,
): { state: SlotState; released: string[] } {
  const released: string[] = [];
  const holds: Record<string, number> = {};
  for (const [tracking, expires] of Object.entries(state.holds)) {
    if (expires > now) {
      holds[tracking] = expires;
    } else {
      released.push(tracking);
    }
  }
  return { state: { ...state, holds }, released };
}

export function countPlaces(
  state: SlotState,
  now: number,
): { holds: number; bookings: number; places_left: number } {
  const activeHolds = Object.entries(state.holds).filter(([, e]) => e > now);
  const left = SLOT_CAPACITY - activeHolds.length - state.bookings.length;
  return {
    holds: activeHolds.length,
    bookings: state.bookings.length,
    places_left: left,
  };
}

export function nextAlarmMs(state: SlotState, now: number): number | null {
  const active = Object.entries(state.holds)
    .filter(([, e]) => e > now)
    .map(([, e]) => e);
  if (active.length === 0) return null;
  return Math.min(...active);
}

export interface HoldResult {
  ok: boolean;
  already_booked?: boolean; // the parcel already holds a booking here: no hold
  reason?: "full";
}

export interface HoldOutcome extends HoldResult {
  state?: SlotState; // the updated state to persist when ok
}

// Hold a place for a parcel. Repeating while the hold is still live just
// extends it, and never takes a second place. A parcel already booked into
// the slot gets no hold at all — it already has a place.
export function applyHold(
  state: SlotState,
  tracking: string,
  now: number,
): HoldOutcome {
  const purged = purgeExpiredHolds(state, now).state;
  if (purged.bookings.includes(tracking)) {
    return { ok: true, already_booked: true };
  }
  const counts = countPlaces(purged, now);
  const existing = purged.holds[tracking];
  if (existing === undefined && counts.places_left <= 0) {
    return { ok: false, reason: "full" };
  }
  const holds = { ...purged.holds, [tracking]: now + HOLD_MS };
  return { ok: true, state: { ...purged, holds } };
}

export interface ConfirmResult {
  ok: boolean;
  idempotent?: boolean; // this exact booking already existed
  reason?: "hold_expired" | "no_hold";
}

// Turn this parcel's live hold into a permanent booking. Idempotent: if the
// parcel is already booked here, nothing changes and no place is taken.
// An expired-but-present hold is distinguished from never having held, so
// the caller hears the right thing (choose again vs. nothing went wrong).
export function applyConfirm(
  state: SlotState,
  tracking: string,
  now: number,
): { result: ConfirmResult; state: SlotState } {
  if (state.bookings.includes(tracking)) {
    return { result: { ok: true, idempotent: true }, state };
  }
  const expiry = state.holds[tracking];
  if (expiry === undefined) {
    return { result: { ok: false, reason: "no_hold" }, state };
  }
  if (expiry > now) {
    const holds = { ...state.holds };
    delete holds[tracking];
    const bookings = [...state.bookings, tracking];
    return {
      result: { ok: true },
      state: { ...state, holds, bookings },
    };
  }
  // The hold exists but has expired. Drop it (and any other expired holds)
  // while reporting hold_expired for this one.
  const purged = purgeExpiredHolds(state, now);
  return {
    result: { ok: false, reason: "hold_expired" },
    state: purged.state,
  };
}

// Free any hold or booking this parcel holds in the slot (used when a
// reschedule moves a parcel off its previous slot).
export function applyRelease(
  state: SlotState,
  tracking: string,
): SlotState {
  const holds = { ...state.holds };
  delete holds[tracking];
  const bookings = state.bookings.filter((t) => t !== tracking);
  return { ...state, holds, bookings };
}

export class DeliverySlot extends StatefulActor {
  private async load(): Promise<SlotState> {
    const existing = await this.ctx.storage.get<SlotState>(SLOT_STATE_KEY);
    if (existing !== undefined && existing !== null) return existing;
    return emptySlotState(this.ctx.id);
  }

  private async rearm(state: SlotState, now: number): Promise<void> {
    const next = nextAlarmMs(state, now);
    if (next !== null) {
      await this.ctx.storage.setAlarm(next);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  async hold(
    tracking: string,
    now: number,
  ): Promise<HoldResult & { places_left: number }> {
    const loaded = await this.load();
    const applied = applyHold(loaded, tracking, now);
    const persist = applied.ok && !applied.already_booked;
    const state = persist
      ? applied.state ?? loaded
      : purgeExpiredHolds(loaded, now).state;
    if (persist) {
      await this.ctx.storage.put(SLOT_STATE_KEY, state);
    }
    await this.rearm(state, now);
    return { ...applied, places_left: countPlaces(state, now).places_left };
  }

  async confirm(
    tracking: string,
    now: number,
  ): Promise<ConfirmResult> {
    const loaded = await this.load();
    const { result, state } = applyConfirm(loaded, tracking, now);
    if (result.ok && result.idempotent) return result;
    // Persist a real booking change, and also persist the expiry cleanup
    // when the caller arrives too late.
    const shouldPersist =
      (result.ok && !result.idempotent) || result.reason === "hold_expired";
    if (shouldPersist) {
      await this.ctx.storage.put(SLOT_STATE_KEY, state);
      await this.rearm(state, now);
    }
    return result;
  }

  async release(tracking: string): Promise<{ released: boolean }> {
    const loaded = await this.load();
    const state = applyRelease(loaded, tracking);
    const changed =
      Object.keys(state.holds).length !== Object.keys(loaded.holds).length ||
      state.bookings.length !== loaded.bookings.length;
    if (changed) {
      await this.ctx.storage.put(SLOT_STATE_KEY, state);
    }
    return { released: changed };
  }

  async placesLeft(now: number): Promise<number> {
    const loaded = await this.load();
    return countPlaces(loaded, now).places_left;
  }

  alarm(alarmInfo: AlarmInfo): Promise<void> {
    const run = async (): Promise<void> => {
      const started = Date.now();
      const loaded = await this.load();
      const purged = purgeExpiredHolds(loaded, started);
      if (purged.released.length > 0) {
        await this.ctx.storage.put(SLOT_STATE_KEY, purged.state);
      }
      await this.rearm(purged.state, started);
      logLine("info", "alarm", {
        request_id: null,
        trace_id: null,
        slot_id: this.ctx.id,
        actor: "DeliverySlot",
        released: purged.released.length,
        retry: alarmInfo.isRetry,
        outcome: "ok",
        duration_ms: Date.now() - started,
      });
    };
    return run();
  }
}
