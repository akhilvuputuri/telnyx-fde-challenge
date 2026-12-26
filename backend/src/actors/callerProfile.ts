// CallerProfile actor: one instance per phone digits. A call counter with
// first/last seen timestamps, incremented by each dynamic-variables webhook
// call, plus the last parcel this phone verified for (recorded by
// verify_caller when the request carries _meta.telnyx_end_user_target) —
// the webhook greets from that, never from a seed table.

import { StatefulActor } from "@telnyx/edge-runtime";

export const PROFILE_STATE_KEY = "state/v2"; // v2: adds the verified-parcel link; nothing real was stored under v1

export interface ProfileState {
  digits: string;
  count: number;
  first_seen: number;
  last_seen: number;
  last_verified_tracking: string | null;
  last_verified_first_name: string | null;
}

export function applyTouch(
  state: ProfileState | null,
  digits: string,
  now: number,
): ProfileState {
  if (state === null || state === undefined) {
    return {
      digits,
      count: 1,
      first_seen: now,
      last_seen: now,
      last_verified_tracking: null,
      last_verified_first_name: null,
    };
  }
  return { ...state, count: state.count + 1, last_seen: now };
}

export function applyLinkVerifiedParcel(
  state: ProfileState | null,
  digits: string,
  tracking: string,
  firstName: string,
): ProfileState {
  const base = state === null || state === undefined
    ? {
        digits,
        count: 0,
        first_seen: 0,
        last_seen: 0,
      }
    : state;
  return {
    ...base,
    last_verified_tracking: tracking,
    last_verified_first_name: firstName,
  };
}

export interface ProfileSnapshot {
  count: number;
  last_verified_tracking: string | null;
  last_verified_first_name: string | null;
}

export class CallerProfile extends StatefulActor {
  async touch(now: number): Promise<ProfileSnapshot> {
    const existing = await this.ctx.storage.get<ProfileState>(PROFILE_STATE_KEY);
    const next = applyTouch(existing ?? null, this.ctx.id, now);
    await this.ctx.storage.put(PROFILE_STATE_KEY, next);
    return {
      count: next.count,
      last_verified_tracking: next.last_verified_tracking,
      last_verified_first_name: next.last_verified_first_name,
    };
  }

  async linkVerifiedParcel(
    tracking: string,
    firstName: string,
  ): Promise<{ recorded: true }> {
    const existing = await this.ctx.storage.get<ProfileState>(PROFILE_STATE_KEY);
    const next = applyLinkVerifiedParcel(existing ?? null, this.ctx.id, tracking, firstName);
    await this.ctx.storage.put(PROFILE_STATE_KEY, next);
    return { recorded: true };
  }
}
