# Spec 16: do not offer the current slot; live metrics (backend/ and docs only)

1. `list_delivery_slots` leaves out the window the parcel is already booked in, and still returns up to three
   others. Add `current_slot_label` (or null) to the result, and mention it in `say` when set. Found live: a
   caller was offered the window they already had. Tests: booked slot omitted, still three offered.
2. New actor `Metrics` (single instance named `global`, class added to telnyx.toml like the others). It keeps
   per-minute buckets for the last 60 minutes: count, errors, and a small latency histogram, per `kind:name`:
   `webhook:variables`, `mcp:<tool>`, `mcp:unauthorized`, and `dep:kv`, `dep:actor`. An error is an exception, a
   5xx, `internal_error`, `flags_unavailable`, `no_conversation`, or a degraded webhook. Business refusals
   (`not_verified`, `not_reschedulable`, wrong postcode) are **not** errors; count them as `refused`.
   Recording must never delay or fail a response: one call per request, after the response is ready, not
   awaited by the caller; use the platform's waitUntil if the runtime types offer it (check node_modules), and
   say in FINDINGS which was used. A failed record is logged, never thrown.
3. `GET /metrics.json`: last 5 and 60 minutes per name: count, errors, refused, p50, p95. Aggregates only: no
   phone numbers, tracking numbers or ids. No auth needed. `Cache-Control: no-store`.
4. These files claim Telnyx sets `telnyx_conversation_id` itself **on voice**: `backend/README.md`,
   `backend/FINDINGS.md`, `assistant/README.md`. Not measured. Change to "may set it on voice; not yet measured".

Tests: bucket roll-over, 60-minute expiry, histogram percentiles, refusal versus error, a failing Metrics actor
does not affect a tool result, `/metrics.json` shape. Done when all backend tests and tsc pass. Touch only
`backend/` and `assistant/README.md`. Do not ship.
