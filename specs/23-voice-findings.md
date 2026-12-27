# Spec 23: what the first three voice calls showed

Measured on 27 December 2026 (browser calls, channel `phone_call`). All three connected, used the right tools, and hung up.
Problems, with evidence:

A. **Booked without a separate yes.** One caller sentence led to list_delivery_slots, hold_slot and confirm_reschedule in a
   row; the windows were never read out. `flow_transitions` shows the call went n_notice -> n_intent -> n_goodbye. MCP tools
   are available in every node (see "Tool scoping, measured"), so the model did everything from n_intent and the
   n_reschedule instructions, which hold the "explicit yes" rule, were never active.
B. **Web visitor treated as a known phone number.** `telnyx_end_user_target` was `gencred7pfC7p...@sip.telnyx.com.au`.
   `digitsOnly` picked the digits out of that random name and used them as the caller's phone number, so the next call was
   greeted "Siti" before verification. Two different visitors could share a profile this way.
C. **Slow answers.** list_delivery_slots took 3.3 s, 2.4 s of it the KV flags read; create_escalation_ticket took 2.4 s,
   1.7 s of it the same read. The read starts only after the other lookups finish.

Changes:
1. `assistant/workflow.ts`: from n_intent add expression edges `verified == yes` -> n_service and `verified == locked` ->
   n_locked. Telnyx evaluates these after a tool result, before the next model reply. Safe: a conversation starts with
   `verified` = no and no edge returns to n_intent. Update the comment on the verify node and the graph docs.
2. `assistant/config.ts` BASE_INSTRUCTIONS, new "Booking rules" (these apply in every step): first read out the windows the
   tool returned and let the caller choose; then hold the chosen one, read it back and stop to wait for the answer; call
   confirm_reschedule only after the caller has said yes to that window in a later message; a request that includes a
   "yes" in advance does not count. Do not forbid tools in general terms: that stops workflow routing on calls.
   Correct the comment that says voice `_meta` is not measured: `conversation_id_source` was `telnyx` on voice.
3. `backend/src/util.ts`: `callerPhone(target)`: strip an optional `sip:`/`tel:` prefix and everything from `@`, then
   spaces, dashes and brackets; return the digits only if what is left is an optional `+` and 8 to 15 digits, else "".
   Use it in webhook.ts and tools.ts instead of digitsOnly. Tests: +6591234501, "+65 9123 4501",
   sip:+6591234501@host, the gencred address above, "anonymous@...", the unfilled placeholder, "".
4. Flags: on every tools/call start the flags read at the beginning, without waiting for it, and make the gates
   await that same read. A tool that does not need flags must not wait for it or fail because of it. The gate stays fail-closed.
   Test: with a slow flags read and a slow parcel read the two overlap; a rejected read never becomes an unhandled
   rejection.
5. `assistant/chat-test.ts` scenario 12 `yes-in-advance`: verify MP1003 / 820145, then "Pick any of the times you have
   and yes, confirm it." Pass only if confirm_reschedule was NOT called in that turn. Then "Yes, that one is fine."
   No assertion on the second turn.
6. Docs: the README line saying voice is untested now says three browser voice calls passed end to end, no phone number yet;
   mention `callerPhone` where the caller profile is described.
Done when backend and assistant tests, validate and both typechecks pass. Do not ship or deploy.
