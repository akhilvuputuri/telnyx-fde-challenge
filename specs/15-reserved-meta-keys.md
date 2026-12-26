# Spec 15: reserved extra_meta names, and no false promises

Live API, on saving spec 14's config: `400 extra_meta key 'telnyx_conversation_id' is reserved and cannot be
set. Reserved keys: telnyx_conversation_id, progressToken, and the telnyx_* prefix.` The platform may
therefore set `telnyx_conversation_id` itself on voice; on chat it does not (measured).

1. `assistant/config.ts`: name the `extra_meta` keys `hotline_conversation_id`, `hotline_call_control_id`,
   `hotline_end_user_target`; values unchanged. Fix the comment. `validate.ts` rejects `extra_meta` keys that
   are `progressToken` or start with `telnyx_`; test it.
2. `backend/src/mcp.ts`: for each of the three, use the usable `telnyx_*` value first, else the usable
   `hotline_*` value. Same checks for both. Tests: hotline only; telnyx only; both (telnyx wins); telnyx is a
   placeholder and hotline is valid (hotline used); both placeholders (`no_conversation`).
   Log `conversation_id_source`: `telnyx`, `hotline` or null on `mcp_request`.
3. After a failed ticket the assistant said "a colleague will still follow up with you", which was untrue.
   In the base instructions and the `escalate` node: promise a follow-up only when create_escalation_ticket
   returned a ticket number in this conversation. Otherwise say plainly that no ticket was made and ask the
   caller to ring back during opening hours. `resched_off` and `locked` speak nodes must not promise it either.
4. Update READMEs and the FINDINGS "Conversation id" section with the reserved-name rejection.

Done when all tests, validate, dry run and both typechecks pass. Do not ship or deploy.
