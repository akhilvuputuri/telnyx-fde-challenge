// CallerProfile actor: one instance per phone digits; a call counter plus
// first/last seen timestamps, incremented by each dynamic-variables webhook
// call.

import { StatefulActor } from "@telnyx/edge-runtime";

export const PROFILE_STATE_KEY = "state";

export interface ProfileState {
  digits: string;
  count: number;
  first_seen: number;
  last_seen: number;
}

export function applyTouch(
  state: ProfileState | null,
  digits: string,
  now: number,
): ProfileState {
  if (state === null || state === undefined) {
    return { digits, count: 1, first_seen: now, last_seen: now };
  }
  return { ...state, count: state.count + 1, last_seen: now };
}

export class CallerProfile extends StatefulActor {
  async touch(now: number): Promise<{ count: number }> {
    const existing = await this.ctx.storage.get<ProfileState>(PROFILE_STATE_KEY);
    const next = applyTouch(existing ?? null, this.ctx.id, now);
    await this.ctx.storage.put(PROFILE_STATE_KEY, next);
    return { count: next.count };
  }
}
