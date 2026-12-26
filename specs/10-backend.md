# Spec 10: parcel hotline backend

One `telnyx.toml` (actor) project in `backend/`, serving the assistant's variables webhook and its
MCP server. Read `spikes/FINDINGS-0*.md` first and reuse the patterns that worked.

A caller rings a fictional Singapore courier, "Merlion Parcel", to track or reschedule a delivery.
Callers may ring from unknown numbers, so everything must also work from tracking number + postcode.

## Routes
- `GET /health`: 200, no dependencies.
- `GET /health/deep`: checks KV read, an actor round trip and an in-process MCP `tools/list`. JSON
  `{ok, checks:{name:{ok,ms,error?}}}`; 200 if all pass, 503 if any fails. Each check times out at 3 s.
- `POST /webhook/variables`: the assistant's dynamic-variables webhook.
- `POST /mcp`: stateless Streamable HTTP MCP with JSON responses. The project is fetch-style, so use the
  SDK's web-standard transport (`webStandardStreamableHttp`), not Express. Other methods: 405.

## Auth: fail closed
- `/mcp` needs `Authorization: Bearer <MCP_TOKEN>`: 401 if wrong, 503 if the secret is not configured.
  Compare in constant time.
- `/webhook/variables` verifies Telnyx's Ed25519 signature over `${timestamp}|${rawBody}`, using headers
  `telnyx-signature-ed25519` (base64) and `telnyx-timestamp` (seconds), with `TELNYX_PUBLIC_KEY` (base64
  raw 32 bytes). Reject timestamps older than 5 minutes. 401 on failure, 503 if the key is missing.
  Confirm the format at https://developers.telnyx.com/docs/development/api-fundamentals/webhooks/receiving-webhooks.md
- Check in the docs how secrets reach a `telnyx.toml` project. Do not create secrets or invent values;
  list what must be set in `backend/README.md`.

## State: which primitive, and why
| State | Where | Why |
|---|---|---|
| Parcel (status, slot, failed verification count) | `Parcel` actor, by tracking number | read-modify-write |
| Slot capacity and holds | `DeliverySlot` actor, by slot id | two callers must not take the last place |
| Caller profile (call count, last seen) | `CallerProfile` actor, by phone digits | counter |
| This call (verified parcel, ticket) | `CallSession` actor, by conversation id | per-call state |
| Feature flags | KV key `flags/v1` (JSON), cached in memory for 60 s | read often, written rarely |

KV reads take about 1 s here and warm actor calls 10-20 ms. On the webhook path use cached flags; if
the cache is cold wait at most 700 ms, then use defaults and refresh in the background.
Defaults: `{"reschedule_enabled":true,"escalation_enabled":true}`.

Seed 6 fictional parcels in `src/seed.ts` (tracking `MP1001`-`MP1006`, 6-digit postcode, recipient first
name, item, status, region `east|west|central`, optional phone). Mix statuses, including one delivered
and one already out for delivery (neither can be rescheduled). A `Parcel` actor loads its seed on first use.

Slots: next 5 days except Sunday, Asia/Singapore time, `am` (9am-1pm) and `pm` (2pm-6pm), capacity 3 per
region. Slot id `2026-12-28_am_east`. Never offer a slot that has already started.

## Webhook response
Return `{"dynamic_variables": {...}}` (nested; a flat object is ignored). All values are strings:
`caller_known` yes/no, `first_name` ("there" if unknown), `call_count`, `open_tracking_number`,
`verified` ("no"), `reschedule_enabled` yes/no, `escalation_enabled` yes/no.
Caller ID can be spoofed: use it for greeting only. Never return address, postcode or item, and never
treat the caller as verified. Budget 1.2 s: if a dependency is slow or fails, still return 200 with safe
defaults and log `degraded: true` with the reason.

## MCP tools
Voice-friendly: every result is one JSON text block with a short `say` sentence plus fields. Expected
failures return `ok:false` with a `reason` code and a `say`, not a protocol error. Normalise spoken input:
"m p 1 0 0 1" -> `MP1001`, "52 01 23" -> `520123`.
1. `verify_caller(tracking_number, postcode)` -> `verified`: `yes|no|locked`. 5 failures lock the parcel
   for 15 minutes. Give the same reply for an unknown parcel and a wrong postcode. On success, record the
   parcel in `CallSession`.
2. `get_parcel_status(tracking_number)`
3. `list_delivery_slots(tracking_number)`: at most 3 slots with places left, with spoken labels
   ("Monday the 28th, morning").
4. `hold_slot(tracking_number, slot_id)`: holds a place for 3 minutes. An alarm in `DeliverySlot` releases
   expired holds; also ignore expired holds on read, since alarms can be late.
5. `confirm_reschedule(tracking_number, slot_id)`: turns the hold into a booking, updates the parcel and
   frees its old slot. Idempotent: repeating it must not take a second place.
6. `create_escalation_ticket(reason, summary)`: one ticket per conversation; repeating returns the same id.

Tools 2-5 must check on the server that `CallSession` for `params._meta.telnyx_conversation_id` is verified
for that parcel; otherwise `reason:"not_verified"`. Never trust the model for this. With no conversation id,
return `reason:"no_conversation"`. Tools 4-5 refuse when `reschedule_enabled` is false.

## Logging
One JSON line per webhook call, tool call, dependency call and alarm: `trace_id` (conversation id, else
`call_control_id`), `request_id`, `event`, `tool`, `outcome`, `duration_ms`, `actor_ms`, `kv_ms`. Mask phone
numbers to the last 4 digits. Never log postcodes, tokens or signatures.

## Structure and tests
Small modules: `src/index.ts` (routing only), `webhook.ts`, `mcp.ts`, `tools.ts`, `auth.ts`, `flags.ts`,
`slots.ts`, `seed.ts`, `log.ts`, `actors/*.ts`. No `any`. No dependency beyond the MCP SDK, zod if the SDK
needs it, and dev tools.
Unit tests with `node:test` against in-memory fakes, under 30 s in total: signature check (valid, tampered,
stale), input normalisation, verify and lock, unverified access refused, last place contested by 10 callers,
hold expiry, confirm twice, slot generation across a Sunday, webhook with KV and an actor failing.

## Done when
- `npm test` and `npx tsc --noEmit` pass.
- Shipped with `telnyx-edge ship`, using a new KV namespace `parcel-hotline-kv`. `/health` is 200;
  `/mcp` and the webhook refuse unsigned or unauthenticated requests on the live URL.
- `backend/README.md` covers routes, secrets to set, and how to test and deploy.
- `backend/FINDINGS.md` records what you ran, real output, and anything unfinished or unverified.
