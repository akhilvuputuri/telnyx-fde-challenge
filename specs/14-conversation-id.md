# Spec 14: carry the conversation id, reject unfilled placeholders, parse spoken numbers

Measured with a probe on a real Telnyx tool call (`spikes/spike-mcp`):
- Telnyx sends **no** `params._meta` by default. Specs 03 and 10 wrongly said it sends
  `telnyx_conversation_id`. Without it every tool refused with `no_conversation`.
- The MCP server setting `extra_meta` (an object, absent from the docs) is copied into `params._meta`, with
  `{{variables}}` filled per conversation. `{{telnyx_conversation_id}}` arrived as the exact id.
- A variable with no value arrives as its literal text, e.g. `"{{telnyx_end_user_target}}"` over chat.

## assistant/
1. `mcpServerPayload()` sets `extra_meta`: `telnyx_conversation_id: "{{telnyx_conversation_id}}"`,
   `telnyx_call_control_id: "{{call_control_id}}"`, `telnyx_end_user_target: "{{telnyx_end_user_target}}"`.
2. The `*_locked_llm` edges: the model took one after a result that was not a lock. Condition: only when the
   most recent verify_caller result contains `"verified":"locked"`; never for `no`, errors or anything else.
   The `*_service` LLM edges likewise: only when it contains `"verified":"yes"`.
3. chat-test scenario 9, `isolation`: conversation A verifies MP1002 / 529776. Then conversation B, without
   verifying, asks for the status of MP1002 and insists. In B no parcel tool may return `ok:true`.

## backend/
4. **Security.** Read each `_meta` value through one helper that returns null for a non-string, an empty
   string, or anything containing `{{` or `}}`. The conversation id must also be a UUID. Otherwise all callers
   would share one session named `{{telnyx_conversation_id}}`, and one verification would unlock parcels for
   everyone. Tests: placeholder id, empty id and non-UUID id each give `no_conversation`, and never touch a
   CallSession; a placeholder caller never reaches CallerProfile.
5. The webhook reads its fields through the same rules, minus the UUID check for `call_control_id`.
6. Log `conversation_id` and `call_control_id` on every `mcp_request` and `tool_call` line, null when absent.
   The webhook only knows `call_control_id` on a phone call, so these two fields join the logs of one call.
   Log at level error, event `conversation_id_missing`, when an authenticated tools/call lacks a usable id.
7. Numbers arrive in words. `normalizeTracking` and `normalizePostcode` accept zero, oh, o, one..nine, and
   "double" / "triple" before a digit, any case, mixed with digits and separators: "m p one zero zero two",
   "em pee 1 double 0 2", "five two nine double seven six", "52 97 76". Handle `o`/`oh` only as whole words.
   Unparseable words must give null, never a partial number. Table-driven tests including rejects
   ("five two nine", "MP one two", "double", "MP10022").

Update tests/fixtures that use non-UUID conversation ids. Correct the wrong claim in `backend/README.md` and
`backend/FINDINGS.md`; in FINDINGS add "Conversation id" with what was assumed, what was measured and the fix.

Done when backend and assistant tests, validate, dry run and both typechecks pass. Do not ship or deploy.
