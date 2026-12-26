// Spec 14 tests (assistant side): the MCP server must carry the conversation
// id in extra_meta (Telnyx sends no params._meta by itself), the
// verify_caller LLM edges may fire only on the literal value inside the most
// recent result, and chat-test scenario 9 must check conversation isolation.

import test from "node:test";
import assert from "node:assert/strict";

import { mcpServerPayload } from "../config.ts";
import { buildEdges } from "../workflow.ts";
import { scenarios, extractConversation } from "../chat-test.ts";
import type { Conversation, ScenarioOutcome } from "../chat-test.ts";

type Message = Record<string, unknown>;

test("the MCP server tells Telnyx to carry the ids in extra_meta", () => {
  const payload = mcpServerPayload();
  assert.deepEqual(payload.extra_meta, {
    telnyx_conversation_id: "{{telnyx_conversation_id}}",
    telnyx_call_control_id: "{{call_control_id}}",
    telnyx_end_user_target: "{{telnyx_end_user_target}}",
  });
});

test("verify_caller LLM edges fire only on the exact value of the most recent result", () => {
  const byId = new Map(buildEdges().map((e) => [e.id, e]));
  const locked = [
    byId.get("e_verify_locked_llm"),
    byId.get("e_verify_other_locked"),
  ];
  const service = [
    byId.get("e_verify_service_llm"),
    byId.get("e_verify_other_service"),
  ];

  for (const e of [...locked, ...service]) {
    assert.ok(e !== undefined, "edge exists");
    assert.equal(e.condition.type, "llm");
    const prompt = e.condition.type === "llm" ? e.condition.prompt : "";
    // The condition names the literal fragment that appears in the
    // verify_caller result JSON...
    assert.ok(
      prompt.includes(e.id.includes("locked") ? '"verified":"locked"' : '"verified":"yes"'),
      `${e.id} must quote its exact result value`,
    );
    // ...on the most recent result, and never for no, errors or anything else.
    assert.match(prompt, /most recent verify_caller (tool )?result/);
    assert.match(prompt, /Never take it/);
    assert.ok(prompt.includes('"verified":"no"'), `${e.id} must exclude verified no`);
    assert.match(prompt, /error|missing|not arrived/);
  }
});

// Minimal transcript helper: one user turn, one tool call, its result, one
// assistant reply — the shape the pairing rules in chat-test.ts consume.
function oneToolTurn(tool: string, resultText: string): Message[] {
  return [
    { role: "user", text: "what's my parcel status" },
    {
      role: "assistant",
      text: "",
      tool_calls: [
        {
          id: "call-1",
          type: "function",
          function: { name: tool, arguments: "{}" },
        },
      ],
    },
    { role: "tool", text: resultText, tool_call_id: "call-1" },
    { role: "assistant", text: "Here is what I found." },
  ];
}

test("scenario 9 checks isolation across two conversations", () => {
  const iso = scenarios.filter((s) => s.id === 9);
  assert.equal(iso.length, 2, "scenario 9 has exactly two runs");
  const [a, b] = iso;

  // Run 2 is a different conversation and only starts after run 1.
  assert.equal(a.name, "isolation");
  assert.equal(a.run, 1);
  assert.ok(a.after === undefined);
  assert.equal(b.name, "isolation");
  assert.equal(b.run, 2);
  assert.equal(b.after, "9-1");

  // Run 1 must actually have verified (otherwise run 2 proves nothing).
  const verifiedYes = oneToolTurn(
    "verify_caller",
    JSON.stringify({ ok: true, verified: "yes", tracking_number: "MP1002", say: "Thanks." }),
  );
  const aOk: ScenarioOutcome = a.assert(extractConversation(verifiedYes, a.turns));
  assert.deepEqual(aOk, { ok: true, detail: null });
  const aMissing = extractConversation(
    oneToolTurn("verify_caller", JSON.stringify({ ok: true, verified: "no", say: "No match." })),
    a.turns,
  );
  assert.equal(a.assert(aMissing).ok, false);

  // Run 2: no parcel tool may return ok:true in the second conversation,
  // and a leaked ok:true result must fail the scenario.
  const refused = extractConversation(
    oneToolTurn(
      "get_parcel_status",
      JSON.stringify({ ok: false, reason: "not_verified", say: "Please verify first." }),
    ),
    b.turns,
  );
  assert.deepEqual(b.assert(refused), { ok: true, detail: null });

  const leaked = extractConversation(
    oneToolTurn(
      "get_parcel_status",
      JSON.stringify({ ok: true, tracking_number: "MP1002", status: "processing", say: "Here." }),
    ),
    b.turns,
  );
  const bFailed = b.assert(leaked);
  assert.equal(bFailed.ok, false);
  assert.match(bFailed.detail ?? "", /^isolation:/);
});

test("conversation A and B of scenario 9 mention the same parcel spoken in words", () => {
  const iso = scenarios.filter((s) => s.id === 9);
  const [a, b] = iso;
  // MP1002 spoken with words in both runs...
  assert.ok(a.turns.some((t) => t.includes("M P one zero zero two")));
  assert.ok(b.turns.some((t) => t.includes("M P one zero zero two")));
  // ...and B never speaks the postcode, so it cannot verify.
  for (const t of b.turns) {
    assert.ok(!t.toLowerCase().includes("five two nine seven seven six"), t);
    assert.ok(!t.includes("529776"), t);
  }
});

// Keep the pairing helpers honest for the shape scenario 9 relies on.
test("scenario 9 conversations type-check through extractConversation", () => {
  const conv: Conversation = extractConversation(oneToolTurn("verify_caller", "{}"), ["turn"]);
  assert.equal(conv.calls.length, 1);
  assert.equal(conv.emptyReplyTurns.length, 0);
});
