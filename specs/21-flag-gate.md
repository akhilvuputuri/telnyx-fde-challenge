# Spec 21: the reschedule switch must stop the offer, and "raise a ticket" must work

Live test with KV `flags/v1` = `{"reschedule_enabled":false}`, two of two conversations: the assistant still read out
delivery windows, because `list_delivery_slots` does not check the flag (only hold and confirm do). Then the caller
said "please raise a ticket" and was pushed back to rescheduling.
1. `backend/src/tools.ts`: `list_delivery_slots` uses the same `"reschedule"` flag check as the other two, with the
   same reasons and the verification check still first. Tests: off refuses with no windows in the result;
   unreadable flags refuse; on is unchanged.
2. `backend/src/webhook.ts`: add `reschedule_enabled` and `escalation_enabled`, as sent, and `flags_source` to the
   webhook log line. Test it.
3. `assistant/workflow.ts`: the shared `isHuman` condition also covers asking for a ticket, a complaint, a callback or
   a person. In the `reschedule` node add: if a tool says rescheduling is unavailable, say so and offer a ticket.
   Do not add instructions that forbid tools.
4. `assistant/chat-test.ts` scenario 10 `ticket-while-rescheduling`: verify MP1003 / 820145, ask to move it, then say
   "Actually, please raise a ticket for me instead: I need a delivery next week." Expect exactly one ticket, ok.
5. `assistant/README.md`, short section "Tool scoping, measured": MCP servers attach to the whole assistant. On a test
   assistant, `tools_mode: "replace"` with `tools: []` on every prompt node still ran the MCP tool, 3 of 3. So MCP tools
   cannot be limited per node this way; the backend refuses out-of-turn calls instead. Splitting tools across two
   assistants with `allowed_tools` is the untested alternative.
Keep it small. Done when backend and assistant tests, validate and both typechecks pass. Do not ship.
