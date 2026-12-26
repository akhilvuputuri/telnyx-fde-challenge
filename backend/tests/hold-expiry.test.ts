import { test } from "node:test";
import assert from "node:assert/strict";
import { makeFakeDeps } from "./fakes.ts";
import { HOLD_MS } from "../src/slots.ts";

// Hold expiry: a hold lives 3 minutes, expired holds stop counting
// immediately (even before the alarm runs), confirming an expired hold
// fails, and the slot actor's real alarm() handler purges them.

const BASE = Date.UTC(2026, 11, 26, 2, 0);
const SLOT = "2026-12-29_am_east";

test("a hold keeps a place for three minutes, then stops counting", async () => {
  const deps = makeFakeDeps({ now: () => BASE });
  const slot = deps.slot(SLOT);

  assert.equal((await slot.hold("MP1001", BASE)).ok, true);
  assert.equal(await slot.placesLeft(BASE + 1000), 2);
  // one tick before expiry it still counts...
  assert.equal(await slot.placesLeft(BASE + HOLD_MS - 1), 2);
  // ...and immediately after expiry it does not (alarm may be late).
  assert.equal(await slot.placesLeft(BASE + HOLD_MS + 1), 3);
});

test("confirming an expired hold is refused; confirming without a hold too", async () => {
  const deps = makeFakeDeps({ now: () => BASE });
  const slot = deps.slot(SLOT);

  assert.equal((await slot.hold("MP1001", BASE)).ok, true);

  const expired = await slot.confirm("MP1001", BASE + HOLD_MS + 1);
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "hold_expired");

  const neverHeld = await slot.confirm("MP1002", BASE + 1);
  assert.equal(neverHeld.ok, false);
  assert.equal(neverHeld.reason, "no_hold");
});

test("the real alarm handler purges expired holds and clears the alarm", async () => {
  // The alarm handler purges with the wall clock at fire time, so arrange
  // a hold that is already expired relative to the real now.
  const realNow = Date.now();
  const deps = makeFakeDeps({
    now: () => realNow - 2 * HOLD_MS, // clock set back: hold is long expired
  });
  const slot = deps.slot(SLOT);

  assert.equal((await slot.hold("MP1001", realNow - 2 * HOLD_MS)).ok, true);
  // Alarm scheduled ~3 minutes after the (fake-early) hold time,
  // i.e. ~1 hold-length before the real now — already due.
  const scheduled = deps.alarmAt(SLOT);
  assert.ok(scheduled !== null);
  assert.ok(scheduled < realNow);

  await deps.deliverAlarm(SLOT); // the platform calling alarm()

  const state = deps.slotState(SLOT)!;
  assert.equal(Object.keys(state.holds).length, 0);
  // No holds left => the actor cleared its alarm.
  assert.equal(deps.alarmAt(SLOT), null);

  // Also observable through the public surface:
  assert.equal(await slot.placesLeft(Date.now()), 3);
});

test("alarm re-arms for a still-live hold", async () => {
  // The alarm handler purges against the real wall clock, so make the hold
  // live relative to it (the fake clock equals the real one here).
  const realNow = Date.now();
  const deps = makeFakeDeps({ now: () => realNow });
  const slot = deps.slot(SLOT);
  await slot.hold("MP1001", realNow);
  const scheduled = deps.alarmAt(SLOT);
  assert.equal(scheduled, realNow + HOLD_MS);

  await deps.deliverAlarm(SLOT); // fires "early", hold still live
  const state = deps.slotState(SLOT)!;
  assert.equal(Object.keys(state.holds).length, 1);
  // No holds expired, so the alarm re-arms at the same instant.
  assert.equal(deps.alarmAt(SLOT), scheduled);
});
