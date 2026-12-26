// Spec 11 review fixes: one test per item, each written to fail against the
// pre-fix code and pass after it. Run the whole file against the old src to
// see exactly these ten failures.

import { test } from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../src/tools.ts";
import { applyHold } from "../src/actors/deliverySlot.ts";
import { applyParcelVerify } from "../src/actors/parcel.ts";
import { SEEDS } from "../src/seed.ts";
import { upcomingSlots } from "../src/slots.ts";
import { mcpToolsListCheck } from "../src/mcp.ts";
import { handleVariablesWebhook } from "../src/webhook.ts";
import { captureLogs, makeFakeDeps, makeTestSigner, testUuid, toolCtx } from "./fakes.ts";

const NOW = Date.UTC(2026, 11, 26, 2, 0); // Sat 26 Dec 2026, 10:00 SGT

async function verifyMP1002(
  deps: ReturnType<typeof makeFakeDeps>,
  conversationId: string,
): Promise<void> {
  const verified = await callTool(
    toolCtx(deps, { conversationId }),
    "verify_caller",
    { tracking_number: "MP1002", postcode: "529776" },
  );
  assert.equal(verified.verified, "yes");
}

// ---- 1. kill switch must fail closed on the tool path ----------------------

test("1a. hold_slot waits out a slow cold KV read instead of running on defaults", async () => {
  const capture = captureLogs();
  // KV answers after 800 ms — slower than the pre-spec-19 700 ms webhook
  // budget, well inside the tool path's 3 s.
  const deps = makeFakeDeps({
    now: () => NOW,
    kvReadMs: 800,
    flagsRead: () => JSON.stringify({ reschedule_enabled: false }),
    backgroundFlags: false,
  });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-1a") });
  await verifyMP1002(deps, testUuid("conv-1a"));
  try {
    const hold = await callTool(ctx, "hold_slot", {
      tracking_number: "MP1002",
      slot_id: "2026-12-26_pm_west",
    });
    assert.equal(hold.ok, false);
    assert.equal(hold.reason, "reschedule_disabled");
  } finally {
    capture.restore();
  }
});

test("1b. unreadable flags with no cached value refuse with flags_unavailable", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({
    now: () => NOW,
    flagsRead: () => {
      throw new Error("kv down");
    },
    backgroundFlags: false,
  });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-1b") });
  await verifyMP1002(deps, testUuid("conv-1b"));
  try {
    const hold = await callTool(ctx, "hold_slot", {
      tracking_number: "MP1002",
      slot_id: "2026-12-26_pm_west",
    });
    assert.equal(hold.ok, false);
    assert.equal(hold.reason, "flags_unavailable");

    const confirm = await callTool(ctx, "confirm_reschedule", {
      tracking_number: "MP1002",
      slot_id: "2026-12-26_pm_west",
    });
    assert.equal(confirm.ok, false);
    assert.equal(confirm.reason, "flags_unavailable");

    const ticket = await callTool(ctx, "create_escalation_ticket", {
      reason: "cannot reach anyone",
      summary: "Flags unreadable",
    });
    assert.equal(ticket.ok, false);
    assert.equal(ticket.reason, "flags_unavailable");
  } finally {
    capture.restore();
  }
});

test("1c. a stale cached flag value is served when KV cannot be read", async () => {
  const capture = captureLogs();
  let clock = NOW;
  let kvDown = false;
  const deps = makeFakeDeps({
    now: () => clock,
    flagsRead: () => {
      if (kvDown) throw new Error("kv down");
      return JSON.stringify({ reschedule_enabled: false });
    },
    backgroundFlags: false,
  });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-1c") });
  await verifyMP1002(deps, testUuid("conv-1c"));
  try {
    const warm = await callTool(ctx, "hold_slot", {
      tracking_number: "MP1002",
      slot_id: "2026-12-26_pm_west",
    });
    assert.equal(warm.ok, false);
    assert.equal(warm.reason, "reschedule_disabled"); // also primes the cache

    clock += 61_000; // the 60 s cache has gone stale
    kvDown = true; // and KV just failed
    const stale = await callTool(ctx, "hold_slot", {
      tracking_number: "MP1002",
      slot_id: "2026-12-26_pm_west",
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, "reschedule_disabled"); // stale, not defaults
  } finally {
    capture.restore();
  }
});

// ---- 2. only offered slot ids are accepted ----------------------------------

test("2. slots outside the offered windows are invalid_slot", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-2") });
  const verified = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1001", // east region
    postcode: "520123",
  });
  assert.equal(verified.verified, "yes");
  try {
    const unoffered = [
      "2026-12-27_am_east", // tomorrow, but a Sunday
      "2027-03-15_am_east", // months away
      "2026-12-26_am_east", // already started today
      "2026-12-28_am_west", // a different region
      "2026-12-28_breakfast_east", // malformed
    ];
    for (const slotId of unoffered) {
      const hold = await callTool(ctx, "hold_slot", {
        tracking_number: "MP1001",
        slot_id: slotId,
      });
      assert.equal(hold.ok, false, `hold ${slotId}`);
      assert.equal(hold.reason, "invalid_slot", `hold ${slotId}`);
      const confirm = await callTool(ctx, "confirm_reschedule", {
        tracking_number: "MP1001",
        slot_id: slotId,
      });
      assert.equal(confirm.ok, false, `confirm ${slotId}`);
      assert.equal(confirm.reason, "invalid_slot", `confirm ${slotId}`);
    }
    // An offered id still works.
    const offered = upcomingSlots(NOW, "east")[0]!.slot_id;
    const held = await callTool(ctx, "hold_slot", {
      tracking_number: "MP1001",
      slot_id: offered,
    });
    assert.equal(held.ok, true);
  } finally {
    capture.restore();
  }
});

// ---- 3. a booked parcel cannot take a second place -------------------------

test("3. holding the slot a parcel is already booked into takes no place", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-3") });
  await verifyMP1002(deps, testUuid("conv-3"));
  try {
    const listed = await callTool(ctx, "list_delivery_slots", {
      tracking_number: "MP1002",
    });
    const chosen = (listed.slots as { slot_id: string }[])[0]!.slot_id;
    await callTool(ctx, "hold_slot", { tracking_number: "MP1002", slot_id: chosen });
    assert.equal(
      (await callTool(ctx, "confirm_reschedule", {
        tracking_number: "MP1002",
        slot_id: chosen,
      })).ok,
      true,
    );

    // Booking established (1 of 3 places). Holding the same window again
    // must not take a second place.
    const again = await callTool(ctx, "hold_slot", {
      tracking_number: "MP1002",
      slot_id: chosen,
    });
    assert.equal(again.ok, true);
    assert.equal(again.already_booked, true);
    assert.deepEqual(deps.slotState(chosen)!.holds, {});
    assert.equal(await deps.slot(chosen).placesLeft(NOW), 2);
  } finally {
    capture.restore();
  }
});

test("3b. applyHold on a booked parcel adds no hold", () => {
  const state = { slot_id: "s", holds: {}, bookings: ["MP1001"] };
  const out = applyHold(state, "MP1001", 0);
  assert.equal(out.ok, true);
  assert.equal(out.already_booked, true);
  assert.equal(out.state, undefined); // nothing to persist: no hold taken
});

// ---- 4. verified must mean recorded ------------------------------------------

test("4. verify_caller refuses when it cannot record the verification", async () => {
  const capture = captureLogs();
  // (a) no conversation id -> the session cannot be written
  const depsA = makeFakeDeps();
  const a = await callTool(
    toolCtx(depsA),
    "verify_caller",
    { tracking_number: "MP1001", postcode: "520123" },
  );
  assert.equal(a.ok, false);
  assert.equal(a.reason, "no_conversation");

  // (b) CallSession recording fails -> internal_error, and the parcel is
  // not verified for the conversation afterwards
  const deps = makeFakeDeps();
  const realSession = deps.session;
  deps.session = (conversationId: string) => ({
    ...realSession(conversationId),
    recordVerifiedParcel: () => Promise.reject(new Error("session down")),
  });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-4") });
  const b = await callTool(ctx, "verify_caller", {
    tracking_number: "MP1001",
    postcode: "520123",
  });
  assert.equal(b.ok, false);
  assert.equal(b.reason, "internal_error");
  const status = await callTool(ctx, "get_parcel_status", {
    tracking_number: "MP1001",
  });
  assert.equal(status.reason, "not_verified");
  capture.restore();
});

// ---- 5. the failure count restarts after a lock expires ---------------------

test("5. one mistake after an expired lock does not lock again", async () => {
  const capture = captureLogs();
  let clock = NOW;
  const deps = makeFakeDeps({ now: () => clock });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-5") });
  const wrong = () =>
    callTool(ctx, "verify_caller", {
      tracking_number: "MP1003",
      postcode: "000000",
    });
  try {
    for (let i = 0; i < 4; i++) {
      assert.equal((await wrong()).verified, "no", `attempt ${i + 1}`);
    }
    assert.equal((await wrong()).verified, "locked"); // 5th failure locks

    clock += 16 * 60_000; // the 15-minute lock has lapsed
    const after = await wrong();
    assert.equal(
      after.verified,
      "no",
      "a fresh count must start after the lock expires",
    );
    for (let i = 0; i < 3; i++) {
      assert.equal((await wrong()).verified, "no", `recount ${i + 1}`);
    }
    assert.equal((await wrong()).verified, "locked"); // 5 fresh failures
  } finally {
    capture.restore();
  }
});

test("5b. applyParcelVerify starts a fresh count once the lock has lapsed", () => {
  const expired = {
    known: true,
    tracking_number: "MP1003",
    postcode: "820145",
    first_name: "Siti",
    item: "medicine",
    status: "delayed" as const,
    region: "central" as const,
    slot_id: null,
    failed_verifications: 5,
    locked_until: NOW - 60_000,
    pending_release_slot_ids: [],
  };
  const one = applyParcelVerify(expired, "000000", NOW);
  assert.equal(one.verified, "no"); // not another immediate lock
  assert.equal(one.state.failed_verifications, 1);
});

// ---- 6. a failed release is kept pending and retried ------------------------

type Deps = ReturnType<typeof makeFakeDeps>;

async function setupBookedAndMoved(
  deps: Deps,
  ctx: ReturnType<typeof toolCtx>,
): Promise<{ slotA: string; slotB: string }> {
  const listed = await callTool(ctx, "list_delivery_slots", {
    tracking_number: "MP1002",
  });
  const slots = (listed.slots as { slot_id: string }[]).map((s) => s.slot_id);
  const slotA = slots[0]!;
  const slotB = slots[1]!;
  assert.ok(slotA !== slotB);
  await callTool(ctx, "hold_slot", { tracking_number: "MP1002", slot_id: slotA });
  const booked = await callTool(ctx, "confirm_reschedule", {
    tracking_number: "MP1002",
    slot_id: slotA,
  });
  assert.equal(booked.ok, true);
  await callTool(ctx, "hold_slot", { tracking_number: "MP1002", slot_id: slotB });
  return { slotA, slotB };
}

function breakReleaseFor(deps: Deps, slotId: string): void {
  const real = deps.slot;
  deps.slot = (id: string) =>
    id === slotId
      ? {
          ...real(id),
          release: () => Promise.reject(new Error("slot actor down")),
        }
      : real(id);
}

test("6. a failed release stays pending and is retried by get_parcel_status", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const realSlot = deps.slot;
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-6") });
  await verifyMP1002(deps, testUuid("conv-6"));
  try {
    const { slotA, slotB } = await setupBookedAndMoved(deps, ctx);
    breakReleaseFor(deps, slotA);

    const moved = await callTool(ctx, "confirm_reschedule", {
      tracking_number: "MP1002",
      slot_id: slotB,
    });
    assert.equal(moved.ok, true);

    // The old place leaked for now (the release failed) and is remembered.
    assert.equal(deps.slotState(slotA)!.bookings.includes("MP1002"), true);
    assert.deepEqual(deps.parcelState("MP1002")!.pending_release_slot_ids, [slotA]);

    // The release works again: get_parcel_status retries and frees it.
    deps.slot = realSlot;
    const status = await callTool(ctx, "get_parcel_status", {
      tracking_number: "MP1002",
    });
    assert.equal(status.ok, true);
    assert.equal(status.current_slot_id, slotB);
    assert.equal(deps.slotState(slotA)!.bookings.includes("MP1002"), false);
    assert.deepEqual(deps.parcelState("MP1002")!.pending_release_slot_ids, []);
  } finally {
    capture.restore();
  }
});

test("6b. a pending release is retried by confirm_reschedule, even on the idempotent repeat", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const realSlot = deps.slot;
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-6b") });
  await verifyMP1002(deps, testUuid("conv-6b"));
  try {
    const { slotA, slotB } = await setupBookedAndMoved(deps, ctx);
    breakReleaseFor(deps, slotA);
    assert.equal(
      (await callTool(ctx, "confirm_reschedule", {
        tracking_number: "MP1002",
        slot_id: slotB,
      })).ok,
      true,
    );
    assert.deepEqual(deps.parcelState("MP1002")!.pending_release_slot_ids, [slotA]);

    // Release works again; repeating confirm (same window B) retries the
    // pending release before the "already scheduled" short-circuit.
    deps.slot = realSlot;
    const repeat = await callTool(ctx, "confirm_reschedule", {
      tracking_number: "MP1002",
      slot_id: slotB,
    });
    assert.equal(repeat.ok, true);
    assert.equal(repeat.idempotent, true);
    assert.equal(deps.slotState(slotA)!.bookings.includes("MP1002"), false);
    assert.deepEqual(deps.parcelState("MP1002")!.pending_release_slot_ids, []);
  } finally {
    capture.restore();
  }
});

// ---- 7. seed data never goes stale -------------------------------------------

test("7. seeds carry no slot booking and status says 'not scheduled yet'", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  for (const seed of SEEDS) {
    const view = await deps.parcel(seed.tracking_number).getView();
    assert.equal(view.slot_id, null, seed.tracking_number);
    assert.deepEqual(view.pending_release_slot_ids, [], seed.tracking_number);
  }
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-7") });
  await verifyMP1002(deps, testUuid("conv-7"));
  try {
    const status = await callTool(ctx, "get_parcel_status", {
      tracking_number: "MP1002",
    });
    assert.equal(status.ok, true);
    assert.equal(status.current_slot_id, null);
    assert.equal(status.current_slot_label, null);
    assert.match(String(status.say), /not scheduled/);
  } finally {
    capture.restore();
  }
});

// ---- 8. slot listing queries the slot actors in parallel --------------------

test("8. list_delivery_slots queries slot actors concurrently", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-8") });
  await verifyMP1002(deps, testUuid("conv-8"));

  let inFlight = 0;
  let maxInFlight = 0;
  const real = deps.slot;
  deps.slot = (id: string) => {
    const inner = real(id);
    return {
      ...inner,
      placesLeft: (t: number) =>
        (async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 20));
          inFlight -= 1;
          return await inner.placesLeft(t);
        })(),
    };
  };
  try {
    const startedAt = Date.now();
    const listed = await callTool(ctx, "list_delivery_slots", {
      tracking_number: "MP1002",
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(listed.ok, true);
    const expected = upcomingSlots(NOW, "west")
      .slice(0, 3)
      .map((s) => s.slot_id);
    assert.deepEqual(
      (listed.slots as { slot_id: string; places_left: number }[]).map((s) => s.slot_id),
      expected,
    );
    assert.ok(maxInFlight >= 2, `placesLeft calls must overlap, saw ${maxInFlight}`);
    assert.ok(elapsed < 250, `a parallel listing must not take ${elapsed}ms`);
  } finally {
    capture.restore();
  }
});

// ---- 9. the MCP health check sends a real request ----------------------------

test("9. mcpToolsListCheck runs a real tools/list through handleMcpPost", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  try {
    const result = await mcpToolsListCheck(deps);
    assert.deepEqual(result, { ok: true });
    // Proof it went through the actual transport: an mcp_request log line
    // with the JSON-RPC method (and no session id).
    const line = capture.lines.find(
      (l) => l["event"] === "mcp_request" && l["rpc_method"] === "tools/list",
    );
    assert.ok(line !== undefined, "no mcp_request line was logged");
    assert.equal(line["status"], 200);
  } finally {
    capture.restore();
  }
});

// ---- 10. identity lives on the profile, not in the seeds ---------------------

const signer = makeTestSigner();

function webhookVars(
  deps: Deps,
  phone: string,
): Promise<Record<string, string>> {
  const rawBody = JSON.stringify({
    data: {
      event_type: "dynamic_variables_resolved",
      payload: {
        telnyx_conversation_channel: "phone",
        telnyx_end_user_target: phone,
        call_control_id: "cc-review-10",
      },
    },
  });
  const ts = Math.floor(Date.now() / 1000);
  return handleVariablesWebhook(
    rawBody,
    { timestampHeader: String(ts), signatureHeader: signer.sign(ts, rawBody) },
    { requestId: "req-10", deps, publicKey: signer.publicKeyBase64 },
  ).then((outcome) => {
    assert.equal(outcome.status, 200);
    return (outcome.body as { dynamic_variables: Record<string, string> })
      .dynamic_variables;
  });
}

test("10. verify_caller links the parcel to the calling phone, and the webhook greets from it", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps(); // real clock: the signature timestamp must line up
  const ctx = toolCtx(deps, {
    conversationId: testUuid("conv-10"),
    endUserTarget: "+65 8123 4599",
  });
  try {
    const verified = await callTool(ctx, "verify_caller", {
      tracking_number: "MP1001",
      postcode: "520123",
    });
    assert.equal(verified.verified, "yes");
    assert.equal(verified.linked_to_caller, true);

    const profile = deps.profileState("6581234599");
    assert.ok(profile !== null, "no profile was written for the caller");
    assert.equal(profile.last_verified_tracking, "MP1001");
    assert.equal(profile.last_verified_first_name, "Mei");

    const vars = await webhookVars(deps, "+65 8123 4599");
    assert.equal(vars.caller_known, "yes");
    assert.equal(vars.first_name, "Mei");
    assert.equal(vars.open_tracking_number, "MP1001");
    assert.equal(vars.verified, "no"); // never verified from caller ID alone
  } finally {
    capture.restore();
  }
});

test("10b. no end_user_target means the link is silently skipped; no phones remain in the seeds", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-10b") });
  try {
    const verified = await callTool(ctx, "verify_caller", {
      tracking_number: "MP1001",
      postcode: "520123",
    });
    assert.equal(verified.verified, "yes");
    assert.equal(verified.linked_to_caller, false);
    assert.equal(deps.profileState("6581234599"), null);

    for (const seed of SEEDS as unknown as Record<string, unknown>[]) {
      assert.equal("phone" in seed, false, "seeds must not carry phone numbers");
      assert.equal("slot_id" in seed, false, "seeds must not carry slot ids");
    }
  } finally {
    capture.restore();
  }
});
