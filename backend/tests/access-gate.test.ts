import { test } from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../src/tools.ts";
import { makeFakeDeps, testUuid, toolCtx } from "./fakes.ts";

const PLAY_SLOT = "2026-12-30_am_west"; // a valid, not-yet-started west slot

// Tools 2-5 must refuse callers the server has not verified, and refuse
// everything when there is no conversation id.
test("gated tools: no conversation id => no_conversation", async () => {
  const deps = makeFakeDeps();
  const ctx = toolCtx(deps); // no conversation
  const cases = [
    ["get_parcel_status", { tracking_number: "MP1001" }],
    ["list_delivery_slots", { tracking_number: "MP1001" }],
    ["hold_slot", { tracking_number: "MP1001", slot_id: PLAY_SLOT }],
    [
      "confirm_reschedule",
      { tracking_number: "MP1001", slot_id: PLAY_SLOT },
    ],
  ] as const;
  for (const [name, args] of cases) {
    const result = await callTool(ctx, name, args as Record<string, unknown>);
    assert.equal(result.ok, false, `${name} should fail`);
    assert.equal(result.reason, "no_conversation", `${name} reason`);
  }
});

test("gated tools: unverified conversation => not_verified", async () => {
  const deps = makeFakeDeps();
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-unverified") });
  const cases = [
    ["get_parcel_status", { tracking_number: "MP1001" }],
    ["list_delivery_slots", { tracking_number: "MP1001" }],
    ["hold_slot", { tracking_number: "MP1001", slot_id: PLAY_SLOT }],
    [
      "confirm_reschedule",
      { tracking_number: "MP1001", slot_id: PLAY_SLOT },
    ],
  ] as const;
  for (const [name, args] of cases) {
    const result = await callTool(ctx, name, args as Record<string, unknown>);
    assert.equal(result.ok, false, `${name} should fail`);
    assert.equal(result.reason, "not_verified", `${name} reason`);
  }
});

test("gated tools: verification of one parcel does not grant another parcel", async () => {
  const deps = makeFakeDeps();
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-partial") });
  const verified = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1001",
    postcode: "520123",
  });
  assert.equal(verified.verified, "yes");

  const other = await callTool(ctx, "get_parcel_status", {
    tracking_number: "MP1002",
  });
  assert.equal(other.ok, false);
  assert.equal(other.reason, "not_verified");
});

test("gated tools: after verification the gated tools work", async () => {
  const deps = makeFakeDeps();
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-ok") });
  await callTool(toolCtx(deps, { conversationId: testUuid("conv-ok") }), "verify_caller", {
    tracking_number: "MP1001",
    postcode: "520123",
  });

  const status = await callTool(ctx, "get_parcel_status", {
    tracking_number: "MP1001",
  });
  assert.equal(status.ok, true);
  assert.equal(status.status, "in_transit");
  // Seeds no longer book slots: the parcel is not scheduled yet.
  assert.equal(status.current_slot_id, null);
  assert.equal(status.current_slot_label, null);
  assert.match(String(status.say), /not scheduled/);

  const slots = await callTool(ctx, "list_delivery_slots", {
    tracking_number: "MP1001",
  });
  assert.equal(slots.ok, true);
  assert.ok((slots.slots as unknown[]).length > 0);
  assert.ok((slots.slots as unknown[]).length <= 3);
});

test("gated tools: an unknown parcel stays hidden behind the verification gate", async () => {
  const deps = makeFakeDeps();
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-unknown-2") });

  // Verifying an unknown parcel is impossible (same reply as a wrong
  // postcode), and asking for it from a session that verified a *different*
  // parcel is refused as not_verified — unknown-ness is indistinguishable,
  // which is exactly what anti-enumeration wants.
  const verified = await callTool(ctx, "verify_caller", {
    tracking_number: "MP9999",
    postcode: "123456",
  });
  assert.equal(verified.verified, "no");

  const other = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1001",
    postcode: "520123",
  });
  assert.equal(other.verified, "yes");

  const status = await callTool(ctx, "get_parcel_status", {
    tracking_number: "MP9999",
  });
  assert.equal(status.ok, false);
  assert.equal(status.reason, "not_verified");
});

test("escalation ticket: no conversation id => no_conversation", async () => {
  const deps = makeFakeDeps();
  const result = await callTool(toolCtx(deps), "create_escalation_ticket", {
    reason: "parcel delayed",
    summary: "Second delay this week",
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_conversation");
});
