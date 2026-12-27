# Merlion Parcel hotline backend

One `telnyx.toml` (Stateful Actors) project serving the Merlion Parcel voice
assistant: the dynamic-variables webhook (`POST /webhook/variables`) and a
stateless Streamable HTTP MCP server (`POST /mcp`). Deployed on Telnyx Edge
Compute: function **parcel-hotline**, id `a8fbb8bc-9a2e-4040-b3d7-8bcdd6d8108d`,
live at <https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com>.

## Routes

| Route | Methods | What it does |
|---|---|---|
| `/health` | GET | 200, touches nothing. |
| `/call` | GET (others 405) | The browser call page: static HTML with the Telnyx widget pinned to `@telnyx/ai-agent-widget@0.37.0` and the parcel table built from `src/seed.ts`, no dependencies, `Cache-Control: no-store`. |
| `/health/deep` | GET | Checks a KV read, a `Parcel` actor round trip and an in-process MCP `tools/list`, each under a 3 s timeout. Answers `{ok, checks:{kv:{ok,ms}, actor:{ok,ms}, mcp_tools_list:{ok,ms}}}`, 200 when all pass, 503 otherwise. |
| `/metrics.json` | GET (others 405) | Live call metrics from the `Metrics` actor (single instance named `global`): the last 5 and 60 minutes per name (`webhook:variables`, `mcp:<tool>`, `mcp:unauthorized`, `dep:kv`, `dep:actor`), each with `count`, `errors`, `refused`, `p50`, `p95`. Aggregates only — no phone numbers, tracking numbers or ids. No auth; `Cache-Control: no-store`; 503 when the actor is unreachable. |
| `/webhook/variables` | POST (others 405) | The assistant's dynamic-variables webhook. Verifies Telnyx's Ed25519 signature over `` `${timestamp}|${rawBody}` `` (headers `telnyx-signature-ed25519`, `telnyx-timestamp`, key in `TELNYX_PUBLIC_KEY`), rejects timestamps older than 5 minutes, and answers within a 2.4 s budget (the assistant's webhook timeout is 3 s): on slow/failing dependencies it still returns 200 with safe defaults and logs `degraded: true` + reason. Response is `{"dynamic_variables": {...}}` with string values: `caller_known`, `first_name`, `call_count`, `open_tracking_number`, `verified` (always `"no"`), `reschedule_enabled`, `escalation_enabled`. Caller ID is used for the greeting only. |
| `/mcp` | POST (others 405) | Stateless Streamable HTTP MCP, JSON responses (`webStandardStreamableHttp` transport, no session). Requires `Authorization: Bearer <MCP_TOKEN>`, compared in constant time. |
| `/cases/<ticket_id>` | GET (others 405) | A stored case file (spec 26). Same bearer token as `/mcp`, same constant-time check. 200 with the JSON file, 401 (or 503 when `MCP_TOKEN` is unset), 400 for a malformed ticket id — the bucket is never touched for one — 404 for an unstored ticket, 503 when the read or the JSON parse fails. |

## Secrets to set

Secrets are org-scoped, created with `telnyx-edge secrets add <NAME> <value>`
and injected into the function as plain environment variables **at deploy
time** — adding or changing one requires re-shipping. This project reads:

| Name | Used by | Format |
|---|---|---|
| `MCP_TOKEN` | `POST /mcp` bearer auth | any non-empty string; while unset the endpoint answers `503 mcp_token_not_configured` (fail closed) |
| `TELNYX_PUBLIC_KEY` | webhook signature verification | base64 of the raw 32-byte Ed25519 public key — `GET https://api.telnyx.com/v2/public_key` returns it as `data.public`; while unset the webhook answers `503 public_key_not_configured` |

Do not commit secret values anywhere.

## MCP tools

Every tool result is one JSON text block: a short `say` sentence plus fields.
Expected failures return `ok:false` with a `reason` code and a `say` — never
protocol errors. Spoken input is normalised, words included: "m p 1 0 0 1",
"m p one zero zero one" and "em pee 1 double 0 1" → `MP1001`; "52 01 23",
"52 97 76" and "five two nine double seven six" → `529776`. An unparseable
word gives `null`, never a partial number.

1. `verify_caller(tracking_number, postcode)` → `verified: yes|no|locked`;
   unknown parcel and wrong postcode give the identical reply; 5 failures
   lock the parcel for 15 minutes; success records the parcel in the
   conversation's `CallSession`.
2. `get_parcel_status(tracking_number)`
3. `list_delivery_slots(tracking_number)` — at most 3 future windows with
   places left, next 5 days except Sundays (Asia/Singapore), `am`/`pm`,
   capacity 3 per region, never one that already started, and never the
   window the parcel is already booked in (the caller is told to keep it,
   not re-offered it); `current_slot_label` (its label, or null) is always
   in the result and mentioned in `say` when set.
4. `hold_slot(tracking_number, slot_id)` — holds a place 3 minutes; a
   `DeliverySlot` alarm releases expired holds and reads ignore them too.
5. `confirm_reschedule(tracking_number, slot_id)` — hold becomes a booking,
   the parcel moves and its old slot is freed; idempotent (repeat calls never
   take a second place).
6. `create_escalation_ticket(reason, summary)` — one ticket per
   conversation; repeating returns the same id. The ticket also queues a
   case file in object storage (see [Case files](#case-files)); the reply
   never waits for the bucket.

Tools 2-5 check server-side (via the `CallSession` actor keyed by the
conversation id in `params._meta`) that this conversation verified this
parcel; otherwise `reason: "not_verified"` (or `no_conversation` when the
request carries no usable conversation id). Where that id comes from matters:
Telnyx itself sends **no** `params._meta` on chat — the assistant's MCP-server
`extra_meta` setting is what puts it there. That setting cannot use the
obvious key names: the API saves them with
`400 ... Reserved keys: telnyx_conversation_id, progressToken, and the
telnyx_* prefix`, so the assistant sets `hotline_conversation_id`,
`hotline_call_control_id` and `hotline_end_user_target` (values
`{{telnyx_conversation_id}}`, `{{call_control_id}}`,
`{{telnyx_end_user_target}}`); on voice the platform sets
`telnyx_conversation_id` itself (measured on 27 December 2026:
`conversation_id_source` was `telnyx`); on chat it does not. A
variable with no
value arrives as its literal text (e.g. `"{{telnyx_end_user_target}}"` over
chat). Every `_meta` value and every webhook payload field is therefore read
through one helper (`src/meta.ts`): a non-string, an empty string or anything
containing `{{`/`}}` is unusable, the conversation id must also be a UUID
(`call_control_id` has no UUID rule), and each of the three ids prefers the
usable `telnyx_*` value, else the usable `hotline_*` value (`mcp_request`
lines log which one supplied the conversation id as `conversation_id_source`
— `telnyx`, `hotline` or null). An unusable conversation id answers
`no_conversation` and never touches a `CallSession`; a placeholder caller
never reaches `CallerProfile`. Tools 3-5 refuse when the
`reschedule_enabled` flag is off (each after verification and the parcel's
reschedulable check). State placement: parcels/slots/calls in
per-entity actors (serialised read-modify-write, so the last slot place cannot
be double-taken), caller counters in a `CallerProfile` actor, feature flags in
KV key `flags/v1` (namespace `parcel-hotline-kv`), cached in memory 60 s. On
the webhook path only a cache that is empty or older than 10 min waits for
KV — at most 2 s, then it serves defaults
`{"reschedule_enabled":true,"escalation_enabled":true}` and refreshes in
the background; a cache between 60 s and 10 min old is answered immediately
(`stale_ms` says how old it is) and refreshed in the background, so the
wait is never repeated. (KV reads measured 644-858 ms — see FINDINGS "Flag
time limit".)

## Metrics

Every `POST /webhook/variables` and `POST /mcp` request accumulates metric
samples during handling (`webhook:variables`; `mcp:<tool>` per tool call;
`mcp:unauthorized` for requests rejected at the bearer gate; `dep:kv` /
`dep:actor` per dependency call), then — after the response is ready — makes
exactly one call to the `Metrics` actor (single instance named `global`,
binding `METRICS` in `telnyx.toml`), never awaited by the caller, so
recording can never delay or fail a response. The runtime types offer no
`waitUntil`, so the flush is a fire-and-forget promise whose failure is
logged as `metrics_record_failed`, never thrown. The actor keeps per-minute
buckets for the last 60 minutes: count, errors, refused and a small latency
histogram per name. An error is an exception, a 5xx, `internal_error`,
`flags_unavailable`, `no_conversation` or a degraded webhook; business
refusals (`not_verified`, `not_reschedulable`, wrong postcode, …) count as
`refused`, including verify_caller's `verified:"no"`/`"locked"`. `GET
/metrics.json` aggregates the last 5 and 60 minutes per name (count, errors,
refused, p50, p95).

## Tracing

The backend owns the shared `CallSession` actor, and it also writes the
call's trace there: one span per hop that touches the conversation, under a
storage key of its own (`trace`), newest 200 kept — separate from the
`state` key that holds the verified parcel and ticket. A span is
`{at, hop: "webhook"|"mcp"|"storage", name, request_id, outcome, reason,
duration_ms, deps: [{dep, ms, outcome}]}`:

- **tools/call** writes one span per call (hop `mcp`, name = tool) with the
  dependency timings the tool already measured (`Parcel.getView`,
  `kv.flags`, …). Recording never changes or fails the result and adds at
  most 250 ms — past that the write is dropped and logged as
  `trace_dropped`.
- **the webhook** sends one read-only `trace()` RPC to the shared actor the
  moment its flags and profile lookups begin — in parallel with them — and
  that is what warms the `CallSession` actor, whose cold start (measured
  728 ms) used to land inside the first verify of a live call; when the
  answer is built it sends one `recordSpan` RPC with the complete span.
  Neither call is waited for past the moment the webhook's own answer is
  ready, so neither can delay or degrade the response; failures are logged
  (`trace_warm_failed`, `trace_dropped`). The live timing of the warmed
  first verify is a measurement for the reviewer's release run.
- **trace_id is the conversation id everywhere** (the actor is named by it),
  and the spans carry no personal data by construction: the actor rebuilds
  every span from a fixed whitelist of fields, so a name, postcode, phone
  number, tool argument, `say` text or tracking number has no field to
  land in. `backend/tests/spec25-trace.test.ts` runs every tool with the
  seed data and asserts none of it appears in the spans.

Reading traces back is the job of the `trace/` reference function, which
binds the same actor type (`CALL_TRACE`) and ships no class — see
[`trace/README.md`](../trace/README.md) for the full story of what is
shared, who owns it, and why sharing beats a second store or a call back
into the backend.

## Case files

Every escalation ticket has a case file in object storage: the private
bucket `merlion-parcel-casefiles-a8fbb8bc` (region `ap-southeast-1`),
bound as `CASE_FILES` in `telnyx.toml`. Object storage rather than KV or
actor state, because the file is written once, read by people, and kept
after the call state is gone — it is never queried or updated.

**Why there are two actors.** Measured live on 27 December 2026, over four
tickets, the object-storage `put` inside the `CallSession` alarm and the next
tool call of the same conversation:

| | ticket 1 | 2 | 3 | 4 |
|---|---|---|---|---|
| object storage `put` in the `CallSession` alarm | 3,445 ms | 1,933 | 1,924 | 1,919 |
| next tool call of the same conversation | 3,379 ms | 1,751 | 1,743 | 1,741 |

Before the change `create_escalation_ticket` took 77 ms on the server. An
actor runs one method at a time, an alarm included, so everything the caller
does next queues behind the upload, and the tool's own span write waits its
full 250 ms. The slow work was in the wrong actor; a shorter timeout would
only hide that. Since spec 31 the write path is two actors:

- **`CallSession`** (one per conversation) keeps the outbox: `ensureTicket`
  — which the `create_escalation_ticket` tool reaches for its one ticket
  per conversation — stores the pending case file (ticket id, created-at,
  conversation id, reason, summary, the verified tracking number if this
  conversation verified one, and the `parcel-trace` URL for the call) in
  the same storage write that stores the ticket id, then sets an alarm for
  now. Its alarm only hands the entry to `CaseWriter.enqueue` and clears it
  when that is acknowledged — and the writer acknowledges only once it
  holds the entry AND its own alarm is armed, so a failed `setAlarm` can
  never strand the file: the error reaches the session, whose outbox keeps
  the entry and retries with the same backoff as the put itself, and past
  24 h logs `case_file_handoff_gave_up` and stops. If the alarm could not
  be scheduled at all (the ticket is stored, nothing retries), a repeated
  `create_escalation_ticket` re-arms it.
- **`CaseWriter`** (type `CaseWriter`, binding `CASE_WRITER`) is one
  instance per ticket id — the instance named by the ticket id. Its
  `enqueue` stores the entry, arms the writer's alarm for now, is
  idempotent for the same ticket, and returns at once: the bucket is never
  touched on the hand-off path, and the enqueue resolves (or throws)
  only once the alarm is armed. Its alarm does the `put`, retries with
  backoff — 5 s, 30 s, 2 min, then every 10 min, at most 24 h from
  creation, after which it logs `case_file_gave_up` and stops — and clears
  the entry; that is the code moved out of `CallSession`, not copied. After
  success it keeps only a small `stored` marker, not the caller's text, so
  a redelivered enqueue (a session crash between the acknowledgement and
  the clear) cannot schedule a second write. One storage span per attempt —
  `ok` or `error`, with the `CASE_FILES.put` timing, and none of the file's
  content — is reported back through `CallSession.recordSpan`. The span
  write is started, never awaited: awaiting it would let the writer's alarm
  queue behind the conversation's `CallSession`, which on a redelivered
  hand-off is itself waiting for this writer's `enqueue` — a deadlock.
  Losing a span is allowed and its rejection is handled, so it never
  causes a second write. A failed attempt spans the fixed code
  `storage_error`, never the raw storage error (the trace page is public,
  so the message — which can name the bucket — stays in the log lines).

After the storage wait the writer's alarm reads its state again and
changes only the pending entry, and only if it still belongs to the same
ticket. The execution model (stateful-actors docs, guarantee 2) promises
one call at a time per instance — "await yields the thread, but the next
call still won't start until your method returns" — so per the docs that
interleaving cannot happen; the re-read is defence in depth and the
handler re-checking state before applying effects, which the alarms page
asks for.

So the caller never waits for object storage (the tool replies with the
ticket id before any bucket call), and neither does the conversation's own
actor: while the bucket write runs in the ticket's `CaseWriter`,
`isVerifiedForParcel` and a repeated `ensureTicket` on the session answer
at once. A storage outage never fails a ticket: the worst a bucket outage
can do is make the file late — or, past 24 h, never, with the giving-up
logged (at the writer's put, or at the session if the hand-off itself
could not be delivered). Repeating `create_escalation_ticket` returns the
same ticket id, adds no second pending entry, and never rewrites a stored
file.

**The binding inside an alarm.** The Telnyx docs show
`[storage.cloudstorage.*]` bindings used from function code (`env.<BINDING>`
in the fetch handler); no doc shows a binding inside a Stateful Actor. It
works: the `CaseWriter` reaches the bucket from inside its `alarm()` through
`this.env`, and that path has been writing real case files since 27 December
2026 (spec 31's four live puts — the timings are in
[`docs/debugging-story.md`](../docs/debugging-story.md#the-upload-that-held-up-the-caller)).
It remains undocumented platform behaviour: if the binding is ever not
injected into the actor's env, the writer's alarm logs
`case_file_retry`/`case_file_gave_up` and the ticket itself still stands.

## Layout

```
telnyx.toml            umbrella manifest: 6 [[actors]] bindings +
                       [storage.kv.FLAGS] + [storage.cloudstorage.CASE_FILES]
telnyx-env.d.ts        generated by `telnyx-edge types`
src/index.ts           routing only; re-exports the actor classes
src/webhook.ts         dynamic-variables handler (budgeted, degrade-safe)
src/mcp.ts             MCP transport + per-request logging
src/cases.ts           GET /cases/<ticket_id> handler (bearer, 400/404/503)
src/casefiles.ts       spec 26 pure helpers: object key, retry schedule, file
                       shape, trace URL
src/meta.ts            one reader for every _meta / webhook field: rejects
                       non-strings, empty strings and unfilled {{placeholders}};
                       conversation ids must be UUIDs; the usable telnyx_* value
                       wins over the hotline_* one
src/tools.ts           the six tools, session gating, input normalisation
src/auth.ts            bearer + Ed25519 webhook signature checks (fail closed)
src/flags.ts           KV flags: 60 s cache, 60 s-10 min stale-serve with a
                       background refresh on the webhook path, 2 s KV budget
                       (3 s fail-closed on the tool path)
src/slots.ts           slot ids, SGT day windows, spoken labels
src/seed.ts            the six fictional parcels
src/log.ts             one JSON line per event (masked phones, no postcodes)
src/metrics.ts         per-request sample recorder + the one post-response
                       Metrics actor call; error/refusal classification
src/trace.ts           span recording helpers: the 250 ms cap on the tool
                       path, the webhook's parallel write, trace_dropped
                       logging; recording never fails a response
src/actors/*.ts        Parcel, DeliverySlot, CallerProfile, CallSession
                       (verified parcel + ticket + case-file outbox + hand-off
                       alarm + call-trace spans, shared with the trace/
                       reference), CaseWriter (one per ticket id: the
                       object-storage put with its retries, span reported
                       through CallSession.recordSpan), Metrics
tests/*.test.ts        node:test suite; tests/fakes.ts hosts the REAL actor
                       classes over an in-memory ctx/storage + alarm
```

## Test and deploy

```bash
npm install          # once
npm test             # node --test tests/*.test.ts (200 tests, <5 s)
npx tsc --noEmit     # strict typecheck (src + tests)
```

Deploy (ship runs `npm ci` + esbuild remotely; takes 1-3 minutes):

```bash
telnyx-edge secrets add MCP_TOKEN "<choose a token>"
telnyx-edge secrets add TELNYX_PUBLIC_KEY "$(curl -s -H "Authorization: Bearer $TELNYX_API_KEY" https://api.telnyx.com/v2/public_key | jq -r .data.public)"
telnyx-edge ship
```

The KV namespace `parcel-hotline-kv` must exist first: `telnyx-edge storage
kv create --name parcel-hotline-kv` (already done; id in `telnyx.toml`).

## Curl recipes against the live URL

```bash
B=https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com

# liveness / dependencies
curl -sS $B/health
curl -sS $B/health/deep

# MCP (needs MCP_TOKEN; without it you get 503 fail-closed)
curl -sS -X POST $B/mcp \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# a tool call. Telnyx sends no _meta by default; the conversation id arrives
# because the assistant's MCP server sets extra_meta ({{variables}} are filled
# per conversation). A UUID id is required — placeholders and non-UUID ids
# answer no_conversation.
curl -sS -X POST $B/mcp \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"verify_caller","arguments":{"tracking_number":"m p one zero zero one","postcode":"52 01 23"},"_meta":{"telnyx_conversation_id":"3f2504e0-4f89-11d3-9a0c-0305e82c3301","telnyx_call_control_id":"v3:CC-1234","telnyx_end_user_target":"+65 9123 4501"}}}'

# a case file, once its alarm has landed (same token as /mcp):
curl -sS $B/cases/T-1a2b3c4d -H "Authorization: Bearer $MCP_TOKEN"

# webhook signature check: with TELNYX_PUBLIC_KEY set, requests without
# telnyx-signature-ed25519 / telnyx-timestamp answer 401; garbage ours below.
curl -sS -X POST $B/webhook/variables -H 'content-type: application/json' \
  -d '{"data":{"payload":{"telnyx_end_user_target":"+65 9123 4501"}}}' -i
```

Try the seeded data with these pairs (fictional):

| Tracking | Postcode | Notes |
|---|---|---|
| MP1001 | 520123 | in transit, east, booked slot `2026-12-29_am_east` |
| MP1002 | 529776 | processing, west |
| MP1003 | 820145 | delayed, central |
| MP1004 | 350089 | out for delivery — cannot be rescheduled |
| MP1005 | 640771 | delivered — cannot be rescheduled |
| MP1006 | 320110 | in transit, central; no phone on file, so callers must verify |

Flip flags by putting JSON at KV key `flags/v1` (namespace
`parcel-hotline-kv`), e.g. `{"reschedule_enabled":false}`; the tool path
picks it up within 60 s (the tools are what enforce the switch), the
webhook path within 10 min (a 60 s-10 min old cache is served stale while
it refreshes).
