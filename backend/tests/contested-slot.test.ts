import { test } from "node:test";
import assert from "node:assert/strict";
import { makeFakeDeps } from "./fakes.ts";

// The scenario the spec calls out: two callers must never take the last
// place. Ten callers race for one remaining place; each call runs through
// the real DeliverySlot actor (per-name serialisation mirrors the
// platform's one-call-at-a-time dispatch), so exactly one hold wins.

const NOW = Date.UTC(2026, 11, 26, 2, 0); // Sat 26 Dec 2026, 10:00 SGT
const SLOT = "2026-12-29_am_east";

test("ten callers race the last place: exactly one hold succeeds", async () => {
  const deps = makeFakeDeps({ now: () => NOW });
  const slot = deps.slot(SLOT);

  // Two of the three places are already taken.
  assert.equal((await slot.hold("MP1001", NOW)).ok, true);
  assert.equal((await slot.hold("MP1002", NOW)).ok, true);
  assert.equal(await slot.placesLeft(NOW), 1);

  const callers = Array.from({ length: 10 }, (_, i) => `MP90${i + 1}`);
  const results = await Promise.all(
    callers.map((c) => slot.hold(c, NOW)),
  );

  const winners = results.filter((r) => r.ok);
  const losers = results.filter((r) => !r.ok);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 9);
  for (const r of losers) {
    assert.equal(r.reason, "full");
  }

  // The state saw exactly one more hold: three places used, none left.
  assert.equal(await slot.placesLeft(NOW), 0);
  const state = deps.slotState(SLOT);
  assert.equal(Object.keys(state!.holds).length, 3);

  // The winner is the one that got in.
  const winner = callers[results.findIndex((r) => r.ok)]!;
  assert.equal(state!.holds[winner] !== undefined, true);
});

test("the same parcel repeating hold never takes a second place", async () => {
  const deps = makeFakeDeps({ now: () => NOW });
  const slot = deps.slot(SLOT);

  // Three repeats by the same parcel: still exactly one hold.
  for (let i = 0; i < 3; i++) {
    assert.equal((await slot.hold("MP1003", NOW + i * 1000)).ok, true);
  }
  const state = deps.slotState(SLOT)!;
  assert.deepEqual(Object.keys(state.holds), ["MP1003"]);

  // Two other parcels fill the remaining two places...
  assert.equal((await slot.hold("MP1001", NOW)).ok, true);
  assert.equal((await slot.hold("MP1002", NOW)).ok, true);
  assert.equal(await slot.placesLeft(NOW), 0);

  // ...and a fourth parcel cannot squeeze in.
  const fourth = await slot.hold("MP1004", NOW);
  assert.equal(fourth.ok, false);
  assert.equal(fourth.reason, "full");
});
