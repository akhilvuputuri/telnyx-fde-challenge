import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseSlotId,
  spokenLabel,
  upcomingDates,
  upcomingSlots,
  weekdayName,
} from "../src/slots.ts";

// Slot times, in SGT (UTC+8): the 26th of December 2026 is a Saturday.
// Sat 26 Dec 10:00 SGT == 02:00 UTC.
const SAT_MORNING = Date.UTC(2026, 11, 26, 2, 0);

test("upcoming dates skip Sundays", () => {
  // Today (Sat 26) + Sun 27 skipped + Mon 28..Thu 31.
  assert.deepEqual(upcomingDates(SAT_MORNING), [
    "2026-12-26",
    "2026-12-28",
    "2026-12-29",
    "2026-12-30",
    "2026-12-31",
  ]);
});

test("a week with two Sundays still offers at most five days", () => {
  assert.deepEqual(upcomingDates(SAT_MORNING).length, 5);
});

test("slots are generated for both windows of every offered day", () => {
  const slots = upcomingSlots(SAT_MORNING, "east");
  const byDate = new Map(slots.map((s) => [s.date, s]));
  assert.equal(slots.length, 9); // 26th am already started: 1 + 2*4
  // Today's am window (09:00 SGT) has already started at 10:00 SGT...
  assert.equal(byDate.has("2026-12-26"), true);
  assert.equal(
    slots.some((s) => s.slot_id === "2026-12-26_am_east"),
    false,
  );
  // ...but today's pm window has not.
  assert.equal(
    slots.some((s) => s.slot_id === "2026-12-26_pm_east"),
    true,
  );
});

test("slot ids parse to start/end/label", () => {
  const info = parseSlotId("2026-12-28_am_east");
  assert.ok(info !== null);
  assert.equal(info.start_ms, Date.UTC(2026, 11, 28, 1, 0)); // 09:00 SGT
  assert.equal(info.end_ms, Date.UTC(2026, 11, 28, 5, 0)); // 13:00 SGT
  assert.equal(info.label, "Monday the 28th, morning");

  const pm = parseSlotId("2026-12-28_pm_central");
  assert.equal(pm!.start_ms, Date.UTC(2026, 11, 28, 6, 0)); // 14:00 SGT
  assert.equal(pm!.label, "Monday the 28th, afternoon");
});

test("malformed slot ids are rejected", () => {
  assert.equal(parseSlotId("2026-12-28_am_north"), null); // bad region
  assert.equal(parseSlotId("2026-12-28_noon_east"), null); // bad period
  assert.equal(parseSlotId("28-12-2026_am_east"), null); // bad date shape
  assert.equal(parseSlotId("2026-02-31_am_east"), null); // impossible date
  assert.equal(parseSlotId(""), null);
  assert.equal(parseSlotId("2026-12-28_am_east "), null); // trailing space
});

test("spoken labels use weekday, ordinal day and morning/afternoon", () => {
  assert.equal(weekdayName("2026-12-28"), "Monday");
  assert.equal(spokenLabel("2026-12-28", "am"), "Monday the 28th, morning");
  assert.equal(spokenLabel("2027-01-01", "pm"), "Friday the 1st, afternoon");
  assert.equal(spokenLabel("2027-01-22", "am"), "Friday the 22nd, morning");
  assert.equal(spokenLabel("2027-01-23", "am"), "Saturday the 23rd, morning");
  assert.equal(spokenLabel("2027-01-21", "am"), "Thursday the 21st, morning");
  assert.equal(spokenLabel("2027-01-11", "pm"), "Monday the 11th, afternoon");
});

test("never offer a slot that has already started", () => {
  // Monday 28 Dec, 10:30 SGT (== 02:30 UTC): the am window started at 09:00.
  const mondayLateMorning = Date.UTC(2026, 11, 28, 2, 30);
  const slots = upcomingSlots(mondayLateMorning, "west");
  assert.equal(
    slots.some((s) => s.slot_id === "2026-12-28_am_west"),
    false,
  );
  assert.equal(
    slots.some((s) => s.slot_id === "2026-12-28_pm_west"),
    true,
  );
  // Nothing offered starts in the past.
  for (const s of slots) {
    assert.ok(s.start_ms > mondayLateMorning, `${s.slot_id} must not have started`);
  }
});

test("a Sunday 'today' offers nothing for today", () => {
  const sundayNoon = Date.UTC(2026, 11, 27, 4, 0); // Sun 27 Dec, 12:00 SGT
  const slots = upcomingSlots(sundayNoon, "central");
  for (const s of slots) {
    assert.ok(s.date !== "2026-12-27");
    assert.equal(slots.some((x) => x.date === "2026-12-27"), false);
  }
  assert.deepEqual(
    new Set(slots.map((s) => s.date)),
    new Set(["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01"]),
  );
});
