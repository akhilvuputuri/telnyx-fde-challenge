import { test } from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../src/tools.ts";
import { makeFakeDeps, testUuid, toolCtx } from "./fakes.ts";

// Confirm is idempotent: repeating it must not take a second place, and a
// reschedule must free the parcel's old slot.

const NOW = Date.UTC(2026, 11, 26, 2, 0); // Sat 26 Dec 2026, 10:00 SGT
const CONV = testUuid("conv-confirm");

interface Setup {
  deps: ReturnType<typeof makeFakeDeps>;
  ctx: ReturnType<typeof toolCtx>;
  chosenSlot: string;
}

async function setup(overrides?: { flagsRaw?: string }): Promise<Setup> {
  const deps = makeFakeDeps({
    now: () => NOW,
    flagsRead: () =>
      overrides?.flagsRaw === undefined ? null : overrides.flagsRaw,
  });
  const ctx = toolCtx(deps, { conversationId: CONV });

  const verified = await callTool(ctx, "verify_caller", {
    // MP1002 is seeded: region west, not scheduled yet.
    tracking_number: "MP1002",
    postcode: "529776",
  });
  assert.equal(verified.verified, "yes");

  const listed = await callTool(ctx, "list_delivery_slots", {
    tracking_number: "MP1002",
  });
  assert.equal(listed.ok, true);
  const slots = listed.slots as { slot_id: string }[];
  assert.ok(slots.length >= 2);
  return { deps, ctx, chosenSlot: slots[0]!.slot_id };
}

test("hold then confirm books the slot; rescheduling frees the old one", async () => {
  const { deps, ctx, chosenSlot } = await setup();
  const secondListing = (await callTool(ctx, "list_delivery_slots", {
    tracking_number: "MP1002",
  })) as unknown as { slots: { slot_id: string }[] };

  // First booking: no previous slot, nothing to free.
  assert.equal((await callTool(ctx, "hold_slot", {
    tracking_number: "MP1002",
    slot_id: chosenSlot,
  })).ok, true);
  const booked = await callTool(ctx, "confirm_reschedule", {
    tracking_number: "MP1002",
    slot_id: chosenSlot,
  });
  assert.equal(booked.ok, true);
  assert.equal(booked.previous_slot_id, null);
  assert.deepEqual(deps.slotState(chosenSlot)!.bookings, ["MP1002"]);

  // Move to a different window: the old place must be freed.
  const nextSlot = secondListing.slots.find((s) => s.slot_id !== chosenSlot)!.slot_id;
  await callTool(ctx, "hold_slot", { tracking_number: "MP1002", slot_id: nextSlot });
  const moved = await callTool(ctx, "confirm_reschedule", {
    tracking_number: "MP1002",
    slot_id: nextSlot,
  });
  assert.equal(moved.ok, true);

  const status = await callTool(ctx, "get_parcel_status", {
    tracking_number: "MP1002",
  });
  assert.equal(status.current_slot_id, nextSlot);
  const oldBookings = deps.slotState(chosenSlot)!.bookings;
  assert.equal(oldBookings.includes("MP1002"), false);
  const bookings = deps.slotState(nextSlot)!.bookings;
  assert.equal(bookings.filter((t) => t === "MP1002").length, 1);
  assert.equal(await deps.slot(nextSlot).placesLeft(NOW), 2);
});

test("confirming twice never takes a second place", async () => {
  const { deps, ctx, chosenSlot } = await setup();

  await callTool(ctx, "hold_slot", {
    tracking_number: "MP1002",
    slot_id: chosenSlot,
  });
  const first = await callTool(ctx, "confirm_reschedule", {
    tracking_number: "MP1002",
    slot_id: chosenSlot,
  });
  assert.equal(first.ok, true);

  const placesBefore = await deps.slot(chosenSlot).placesLeft(NOW);

  // Second confirm: the tool short-circuits because the parcel is already
  // booked into this exact slot.
  const second = await callTool(ctx, "confirm_reschedule", {
    tracking_number: "MP1002",
    slot_id: chosenSlot,
  });
  assert.equal(second.ok, true);
  assert.equal(second.idempotent, true);

  // ...and even if the tool-level guard were bypassed, the slot actor's own
  // bookings-list membership keeps it idempotent.
  const direct = await deps.slot(chosenSlot).confirm("MP1002", NOW);
  assert.equal(direct.ok, true);
  assert.equal(direct.idempotent, true);

  assert.equal(await deps.slot(chosenSlot).placesLeft(NOW), placesBefore);
  assert.equal(deps.slotState(chosenSlot)!.bookings.filter((t) => t === "MP1002").length, 1);
});

test("confirm without a hold is refused", async () => {
  const { ctx } = await setup();
  const result = await callTool(ctx, "confirm_reschedule", {
    tracking_number: "MP1002",
    slot_id: "2026-12-31_am_west", // valid, upcoming, but never held
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_hold");
});

test("confirm into an expired hold is refused with hold_expired", async () => {
  let clock = NOW;
  const deps = makeFakeDeps({ now: () => clock });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-expired") });
  await callTool(ctx, "verify_caller", {
    tracking_number: "MP1002",
    postcode: "529776",
  });
  const listed = await callTool(ctx, "list_delivery_slots", {
    tracking_number: "MP1002",
  });
  const chosen = (listed.slots as { slot_id: string }[])[0]!.slot_id;

  // Hold at clock; the hold expires three minutes later.
  assert.equal(
    (await callTool(ctx, "hold_slot", {
      tracking_number: "MP1002",
      slot_id: chosen,
    })).ok,
    true,
  );

  clock = NOW + 181_000; // one second past the hold's expiry
  const result = await callTool(ctx, "confirm_reschedule", {
    tracking_number: "MP1002",
    slot_id: chosen,
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "hold_expired");
});

test("rescheduling is refused when the flag is off, and so are holds", async () => {
  const deps = makeFakeDeps({
    now: () => NOW,
    flagsRead: () => JSON.stringify({ reschedule_enabled: false }),
  });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-flag-off") });
  await callTool(ctx, "verify_caller", {
    tracking_number: "MP1002",
    postcode: "529776",
  });

  const hold = await callTool(ctx, "hold_slot", {
    tracking_number: "MP1002",
    slot_id: "2026-12-29_am_west",
  });
  assert.equal(hold.ok, false);
  assert.equal(hold.reason, "reschedule_disabled");

  const confirm = await callTool(ctx, "confirm_reschedule", {
    tracking_number: "MP1002",
    slot_id: "2026-12-29_am_west",
  });
  assert.equal(confirm.ok, false);
  assert.equal(confirm.reason, "reschedule_disabled");
});

test("delivered and out-for-delivery parcels cannot be rescheduled at all", async () => {
  const deps = makeFakeDeps({ now: () => NOW });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-frozen") });
  for (const [tracking, postcode] of [
    ["MP1005", "640771"], // delivered
    ["MP1004", "350089"], // out for delivery
  ] as const) {
    const verified = await callTool(ctx, "verify_caller", {
      tracking_number: tracking,
      postcode,
    });
    assert.equal(verified.verified, "yes", tracking);

    const listed = await callTool(ctx, "list_delivery_slots", {
      tracking_number: tracking,
    });
    assert.equal(listed.ok, false);
    assert.equal(listed.reason, "not_reschedulable");

    const hold = await callTool(ctx, "hold_slot", {
      tracking_number: tracking,
      slot_id: "2026-12-29_am_east",
    });
    assert.equal(hold.ok, false);
    assert.equal(hold.reason, "not_reschedulable");
  }
});
