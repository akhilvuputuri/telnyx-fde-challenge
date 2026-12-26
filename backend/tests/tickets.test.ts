import { test } from "node:test";
import assert from "node:assert/strict";
import { callTool } from "../src/tools.ts";
import { makeFakeDeps, testUuid, toolCtx } from "./fakes.ts";

// One ticket per conversation: repeating returns the same id.

const NOW = Date.UTC(2026, 11, 26, 2, 0);

test("create_escalation_ticket returns the same id when repeated", async () => {
  const deps = makeFakeDeps({ now: () => NOW });
  const ctx = toolCtx(deps, { conversationId: testUuid("conv-ticket") });

  const first = await callTool(ctx, "create_escalation_ticket", {
    reason: "parcel delayed",
    summary: "Second delay this week",
  });
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  assert.match(first.ticket_id as string, /^T-[0-9a-f]{8}$/);

  const second = await callTool(ctx, "create_escalation_ticket", {
    reason: "still no update",
    summary: "Caller asked for a human",
  });
  assert.equal(second.ok, true);
  assert.equal(second.created, false);
  assert.equal(second.ticket_id, first.ticket_id);
});

test("different conversations get different tickets", async () => {
  const deps = makeFakeDeps({ now: () => NOW });
  const a = await callTool(toolCtx(deps, { conversationId: testUuid("conv-a") }), "create_escalation_ticket", {
    reason: "r",
    summary: "s",
  });
  const b = await callTool(toolCtx(deps, { conversationId: testUuid("conv-b") }), "create_escalation_ticket", {
    reason: "r",
    summary: "s",
  });
  assert.notEqual(a.ticket_id, b.ticket_id);
});

test("escalation disabled by the flag is refused", async () => {
  const deps = makeFakeDeps({
    now: () => NOW,
    flagsRead: () => JSON.stringify({ escalation_enabled: false }),
  });
  const result = await callTool(
    toolCtx(deps, { conversationId: testUuid("conv-no-esc") }),
    "create_escalation_ticket",
    { reason: "r", summary: "s" },
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "escalation_disabled");
});

test("tickets work without prior verification (frustrated callers)", async () => {
  const deps = makeFakeDeps({ now: () => NOW });
  const result = await callTool(
    toolCtx(deps, { conversationId: testUuid("conv-unverified-but-angry") }),
    "create_escalation_ticket",
    { reason: "cannot verify", summary: "postcode never accepted" },
  );
  assert.equal(result.ok, true);
});
