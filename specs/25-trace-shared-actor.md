# Spec 25: one call's whole path, read through a shared actor

Stretch goals: distributed tracing, shared actors. Today the ids are in the logs but nobody can open one call and see it.
Read https://developers.telnyx.com/docs/edge-compute/stateful-actors/shared-actors.md first.

**Backend (owner of `CallSession`)**
1. `CallSession.recordSpan(span)` and `trace()`. Spans live under their own storage key, newest 200 kept. A span is
   `{at, hop: "webhook"|"mcp"|"storage", name, request_id, outcome, reason, duration_ms, deps:[{dep, ms, outcome}]}`.
   `trace()` returns null for a conversation with nothing recorded and must not write.
   **No personal data, by construction**: no names, postcodes, phone numbers, tool arguments, `say` text or tracking
   numbers. Test it by running every tool with the seed data and asserting none of it appears in the spans.
2. tools/call: one span per call, with the dependency timings already measured. Recording never changes or fails the
   result, and adds at most 250 ms (then it is dropped and logged as `trace_dropped`).
3. Webhook: start one span write for the conversation in parallel with the flags and profile lookups. This also warms the actor,
   whose cold start was 728 ms inside the first verify on a live call. The webhook never waits for it past the moment
   its own answer is ready, and it never counts as degraded.
4. `trace_id` stays the conversation id everywhere.

**New function `trace/` (`parcel-trace`), a reference that ships no actor class**
5. Scaffold with `telnyx-edge new-func --actor --name=parcel-trace` (this registers it; keep its func_id), move it to
   `trace/`, delete the example actor. `[[actors]] binding = "CALL_TRACE", type = "CallSession"`. The stub type exposes only
   `trace()`, so this function has no way to write.
6. `GET /trace/<uuid>.json` and `GET /trace/<uuid>` (HTML timeline: hops in order, start offset, duration, dependencies,
   failures marked; escape everything; readable on a phone; auto-refresh every 3 s for the live demo). Not a UUID: 400
   without touching an actor. Unknown: 404. `/health/liveness`, `/health/readiness`. `/` explains what it is. JSON logs as elsewhere.
7. Tests in both projects. READMEs: what is shared, who owns it, and why sharing beats a second store or a call to the backend.
Do not run `telnyx-edge ship`; the reviewer releases.
Commits: at least (a) actor methods, (b) tool spans, (c) webhook span, (d) trace function, (e) docs.
