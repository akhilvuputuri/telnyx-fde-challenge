// Spec 15 tests (assistant side): reserved extra_meta names, and no false
// promises. The live API rejects saving extra_meta keys named progressToken
// or telnyx_* (the observed 400 named telnyx_conversation_id as reserved), so
// the hotline's three keys are hotline_*-named with their {{variable}}
// values unchanged, and validate.ts must keep it that way. And after a failed
// ticket the assistant promised "a colleague will still follow up with you",
// which was untrue: since spec 27 the care assistant owns tickets, so a
// follow-up may be promised only by the care desk, and only when
// create_escalation_ticket actually returned a ticket number.

import test from "node:test";
import assert from "node:assert/strict";

import { BASE_INSTRUCTIONS, CARE_INSTRUCTIONS, mcpServerPayload } from "../config.ts";
import { buildCareNodes, CARE_NODES, buildNodes, N } from "../workflow.ts";
import { validateExtraMetaKeys } from "../validate.ts";

test("extra_meta keys are hotline_*-named; the {{variable}} values are unchanged", () => {
  assert.deepEqual(mcpServerPayload().extra_meta, {
    hotline_conversation_id: "{{telnyx_conversation_id}}",
    hotline_call_control_id: "{{call_control_id}}",
    hotline_end_user_target: "{{telnyx_end_user_target}}",
  });
});

test("validate rejects reserved extra_meta keys and accepts hotline_* ones", () => {
  // The shipped config is fine (it must never trip the live 400).
  assert.deepEqual(validateExtraMetaKeys(mcpServerPayload().extra_meta), []);

  const rejected: Array<[string, string]> = [
    ["telnyx_conversation_id", "the key the live API named in its 400"],
    ["telnyx_call_control_id", "any other telnyx_* key"],
    ["telnyx_whatever", "the whole telnyx_* prefix is reserved"],
    ["progressToken", "MCP's own reserved key"],
  ];
  for (const [key, why] of rejected) {
    const errors = validateExtraMetaKeys({ [key]: "1" });
    assert.equal(errors.length, 1, `${key} (${why})`);
    assert.match(errors[0]!, /is reserved/);
    assert.ok(errors[0]!.includes(key));
  }

  // Non-reserved names pass, a missing or empty extra_meta does not.
  assert.deepEqual(
    validateExtraMetaKeys({ hotline_conversation_id: "1", anything_else: "2" }),
    [],
  );
  assert.equal(validateExtraMetaKeys(undefined).length, 1);
  assert.equal(validateExtraMetaKeys({}).length, 1);
});

test("a follow-up is promised only when a ticket number actually came back", () => {
  // The care assistant's instructions carry the honesty rule...
  assert.ok(
    CARE_INSTRUCTIONS.includes(
      "Promise a follow-up only when create_escalation_ticket returned a ticket number in this conversation",
    ),
  );
  assert.ok(CARE_INSTRUCTIONS.includes("no ticket was made"));
  assert.ok(CARE_INSTRUCTIONS.includes("ring back during opening hours"));

  const careNodes = new Map(buildCareNodes("tool-<shared>").map((n) => [n.id, n]));

  // ...the care step asks for ring-back wording on every failed path...
  const care = careNodes.get(CARE_NODES.care)!;
  const careText = care.type === "prompt" ? care.instructions : "";
  assert.match(careText, /only then say a colleague will follow up/);
  assert.match(careText, /no ticket was made/);
  assert.match(careText, /ring back during opening hours/);
  assert.ok(
    !careText.includes("A human colleague will follow up with the caller."),
    "the care step must not open with a follow-up promise",
  );

  // ...and the main assistant has no ticket tool, so it must never promise
  // one: it passes the caller to the care desk instead.
  assert.ok(!BASE_INSTRUCTIONS.includes("create_escalation_ticket"));
  assert.match(BASE_INSTRUCTIONS, /You cannot create tickets/);
  assert.match(BASE_INSTRUCTIONS, /passing them to the care desk/);

  // The speak nodes that hand over to care promise nothing at all.
  const noPromise = /colleague|follow(?:ing)? up|will (?:call|ring) you back/i;
  const mainNodes = new Map(buildNodes("tool-<shared>").map((n) => [n.id, n]));
  for (const id of [N.resched_off, N.locked]) {
    const node = mainNodes.get(id)!;
    const message = node.type === "speak" ? node.message : "";
    assert.ok(message.trim() !== "", `${id} must still speak`);
    assert.doesNotMatch(message, noPromise, `${id} must not promise a follow-up`);
  }
});
