import { test } from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../src/tools.ts";
import { makeFakeDeps, testUuid, toolCtx } from "./fakes.ts";

// Verify-and-lock behaviour, driven through the real tool logic over the
// in-memory Parcel fake (which runs the actor's pure logic).

test("verify_caller: correct tracking number and postcode verify", async () => {
  const deps = makeFakeDeps();
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-verify") });
  const result = await callTool(ctx, "verify_caller", {
    tracking_number: "m p 1 0 0 1",
    postcode: "52 01 23",
  });
  assert.equal(result.ok, true);
  assert.equal(result.verified, "yes");
  assert.equal(result.first_name, "Mei");
  assert.equal(result.linked_to_caller, false); // no end_user_target in this request
});

test("verify_caller: unknown parcel and wrong postcode give the same reply", async () => {
  const deps = makeFakeDeps();
  const ctx = toolCtx(deps);

  const wrongPostcode = await callTool(toolCtx(ctx.deps), "verify_caller", {
    tracking_number: "MP1001",
    postcode: "000000",
  });
  const unknownParcel = await callTool(toolCtx(ctx.deps), "verify_caller", {
    tracking_number: "MP9999",
    postcode: "520123",
  });

  assert.equal(wrongPostcode.ok, true);
  assert.equal(wrongPostcode.verified, "no");
  assert.equal(unknownParcel.ok, true);
  assert.equal(unknownParcel.verified, "no");
  // Identical replies: no way to tell a wrong postcode from a wrong tracking
  // number.
  assert.equal(wrongPostcode.say, unknownParcel.say);
});

test("verify_caller: five failures lock the parcel for 15 minutes", async () => {
  let nowMs = Date.UTC(2026, 11, 26, 2, 0); // Sat 26 Dec 2026, 10:00 SGT
  const deps = makeFakeDeps({ now: () => nowMs });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-lock") });

  for (let i = 1; i <= 4; i++) {
    const result = await callTool(ctx, "verify_caller", {
      tracking_number: "MP1003",
      postcode: "000000",
    });
    assert.equal(result.verified, "no", `attempt ${i} should be 'no'`);
  }

  // 5th failure locks.
  const fifth = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1003",
    postcode: "000000",
  });
  assert.equal(fifth.verified, "locked");
  assert.equal(fifth.locked_for_minutes, 15);

  // Even the correct postcode is refused while locked.
  const whileLocked = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1003",
    postcode: "820145",
  });
  assert.equal(whileLocked.verified, "locked");

  // ...and the lock expires in 15 minutes; now after 14 minutes it holds.
  nowMs += 14 * 60_000;
  const stillLocked = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1003",
    postcode: "820145",
  });
  assert.equal(stillLocked.verified, "locked");
  assert.equal(stillLocked.locked_for_minutes, 1);

  // After 16 minutes the parcel verifies again.
  nowMs += 2 * 60_000;
  const after = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1003",
    postcode: "820145",
  });
  assert.equal(after.verified, "yes");
});

test("verify_caller: a successful verify resets the failure count", async () => {
  let nowMs = Date.UTC(2026, 11, 26, 2, 0);
  const deps = makeFakeDeps({ now: () => nowMs });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-reset") });

  for (let i = 0; i < 4; i++) {
    await callTool(ctx, "verify_caller", {
      tracking_number: "MP1006",
      postcode: "000000",
    });
  }
  const ok = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1006",
    postcode: "320110",
  });
  assert.equal(ok.verified, "yes");

  // The counter started over: it takes five more failures to lock.
  for (let i = 0; i < 4; i++) {
    const r = await callTool(ctx, "verify_caller", {
      tracking_number: "MP1006",
      postcode: "000000",
    });
    assert.equal(r.verified, "no");
  }
  const fifth = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1006",
    postcode: "000000",
  });
  assert.equal(fifth.verified, "locked");
});

test("verify_caller: invalid inputs are refused without touching the parcel", async () => {
  const deps = makeFakeDeps();
  const ctx = toolCtx(deps);
  const badTracking = await callTool(ctx, "verify_caller", {
    tracking_number: "MP99",
    postcode: "520123",
  });
  assert.equal(badTracking.ok, false);
  assert.equal(badTracking.reason, "invalid_input");

  const badPostcode = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1001",
    postcode: "52 0",
  });
  assert.equal(badPostcode.ok, false);
  assert.equal(badPostcode.reason, "invalid_input");
});
