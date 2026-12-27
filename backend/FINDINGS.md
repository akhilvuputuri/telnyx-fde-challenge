# FINDINGS — Spec 10, parcel hotline backend

Date: 2026-12-26/27 · Function **parcel-hotline** · func id `a8fbb8bc-9a2e-4040-b3d7-8bcdd6d8108d`
Live URL: `https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com`

Everything below was actually run; outputs are pasted from the commands.
What did **not** work or could not be verified is listed at the end, plainly.

## What was built

One `telnyx.toml` umbrella project in `backend/` (not `func.toml`) with four
[[actors]] bindings (`PARCEL:Parcel`, `DELIVERY_SLOT:DeliverySlot`,
`CALLER_PROFILE:CallerProfile`, `CALL_SESSION:CallSession`) — since spec 16
also `METRICS:Metrics` — plus one KV binding
(`FLAGS`, namespace `parcel-hotline-kv`), and two HTTP surfaces:

- `GET /health`, `GET /health/deep`
- `POST /webhook/variables` — Telnyx Ed25519-signed dynamic-variables webhook
- `POST /mcp` — stateless Streamable HTTP MCP (SDK's
  `WebStandardStreamableHTTPServerTransport`, `enableJsonResponse`, no session),
  bearer `MCP_TOKEN`, 405 for every other method

State placement follows the spec table: parcel (status/slot/failure
count/lock) in `Parcel` (one actor per tracking number, serialised
read-modify-write), capacity + 3-minute holds (+ alarm) in `DeliverySlot`,
call counter in `CallerProfile`, verified-parcel + ticket in `CallSession`
(keyed by the conversation id in `params._meta.telnyx_conversation_id` —
which, per the "Conversation id" section below, arrives only because the
assistant's MCP-server `extra_meta` setting puts it there; spec 10 wrongly
assumed Telnyx sends `_meta` by default), flags in KV `flags/v1`
cached 60 s in memory (700 ms budget on the webhook path at the time,
raised to 2 s by the "Flag time limit" fix below — defaults
`{"reschedule_enabled":true,"escalation_enabled":true}`, background refresh).

## Commands (verbatim, trimmed) and their results

### Setup

```
$ telnyx-edge storage kv create --name parcel-hotline-kv
KV ID          20a416ab-e1d2-4f51-be7f-30c228c55363
Status         provision_ok

$ telnyx-edge new-func --actor -l ts -n parcel-hotline   # run inside backend/
Name: parcel-hotline
ID: a8fbb8bc-9a2e-4040-b3d7-8bcdd6d8108d

$ telnyx-edge types
    env.PARCEL → ActorNamespace<Parcel>
    env.DELIVERY_SLOT → ActorNamespace<DeliverySlot>
    env.CALLER_PROFILE → ActorNamespace<CallerProfile>
    env.CALL_SESSION → ActorNamespace<CallSession>
    env.FLAGS → KvNamespace
```

Note: `telnyx-edge new-func` fails with
`NotFound: FileSystem.access (...)` when run in a directory that does not
already exist (it was run with `backend/` pre-created and succeeded). The
scaffold was then lifted one level so the project root is `backend/` itself.

### Typecheck and tests

```
$ npx tsc --noEmit                          # exit 0
$ npm test                                  # node --test tests/*.test.ts
# tests 69
# suites 0
# pass 69
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 1282.023791
```

69 unit tests run in ~1.3 s against in-memory fakes that host the **real**
actor classes (`new Parcel(ctx, env)` with a fake `ctx.storage` incl.
`setAlarm`/`deleteAlarm`, plus a per-name promise queue that mirrors the
platform's serialised per-instance dispatch). Covered: signature valid /
tampered / stale (real Ed25519 keypair), constant-time bearer, input
normalisation, verify + 5-strike lock, unknown-parcel vs wrong-postcode
indistinguishability, unverified/no-conversation refusal for tools 2-5,
last place contested by 10 callers (exactly 1 winner), hold expiry (read-side
ignore + real `alarm()` purge + re-arm), confirm-twice idempotency (tool layer
short-circuit *and* slot-actor bookings layer), slot generation across a
Sunday, webhook with KV failing and with the profile actor failing (both →
200 + `degraded:true` + reason), log-line shape/masking, ticket idempotence,
and in-process MCP (initialize, tools/list, tools/call through the actual SDK
transport).

### Ship

```
$ telnyx-edge ship --yes
# (first attempt was cut off by my own 100 s command limit...)
$ telnyx-edge ship --yes
Error: shipping failed: API error (HTTP 409): A ship or delete operation is
already in progress for this function; try again later
# the first (killed) ship continued server-side and finished:
$ telnyx-edge ship status parcel-hotline
✅ The function's latest build succeeded.
$ telnyx-edge list
a8fbb8bc-9a2e-4040-b3d7-8bcdd6d8108d   parcel-hotline   deploy_ok
   Dec 26, 2026, 15:38    Dec 26, 2026, 16:02
   https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com
```

Killing the local `ship` process does **not** abort the deploy: the platform
kept going, the next `ship` got a 409 "Function Busy" until it finished, and
the revision went `deploy_ok` on its own. (`telnyx-edge ship` takes well over
100 s; the CLI needs to be run in the background or with a longer cap.)

### Bindings and actor types are live

```
$ telnyx-edge actors list
TYPE            STATUS   OWNER FUNCTION                         CREATED
CallSession     ready    a8fbb8bc-9a2e-4040-b3d7-8bcdd6d8108d   Dec 26, 2026, 16:00
Parcel          ready    a8fbb8bc-9a2e-4040-b3d7-8bcdd6d8108d   Dec 26, 2026, 16:00
DeliverySlot    ready    a8fbb8bc-9a2e-4040-b3d7-8bcdd6d8108d   Dec 26, 2026, 16:00
CallerProfile   ready    a8fbb8bc-9a2e-4040-b3d7-8bcdd6d8108d   Dec 26, 2026, 16:00

$ telnyx-edge inspect parcel-hotline   # BINDINGS table
CALLER_PROFILE   actor   CallerProfile                          ready    owner
CALL_SESSION     actor   CallSession                            ready    owner
DELIVERY_SLOT    actor   DeliverySlot                            ready    owner
FLAGS            kv      20a416ab-e1d2-4f51-be7f-30c228c55363   ready    -
PARCEL           actor   Parcel                                 ready    owner
```

### Live URL checks

```
$ GET /health            -> 200 (0.43 s)
$ GET /health/deep (cold):
{"ok":true,"checks":{"kv":{"ok":true,"ms":1089},"actor":{"ok":true,"ms":685},"mcp_tools_list":{"ok":true,"ms":17}}}
$ GET /health/deep (warm):
{"ok":true,"checks":{"kv":{"ok":true,"ms":984},"actor":{"ok":true,"ms":12},"mcp_tools_list":{"ok":true,"ms":1}}}
$ POST /webhook/variables, no signature headers ->
   {"error":"public_key_not_configured"}  [503]
$ POST /webhook/variables, garbage signature/timestamp ->
   {"error":"public_key_not_configured"}  [503]
$ POST /mcp, no bearer ->
   {"error":"mcp_token_not_configured"}  [503]
$ POST /mcp, wrong bearer ->
   {"error":"mcp_token_not_configured"}  [503]
$ GET /mcp          -> 405      $ POST /health        -> 405
$ GET /webhook/variables -> 405 ({"error":"method not allowed"})
$ PATCH /health/deep -> 405      $ GET /nope           -> 404
```

Latency profile on this function matches spike 02: warm actor round trip
11-12 ms, fresh actor placement ~685 ms, KV read ~1.0-1.1 s — which is
exactly why the flags are cached (60 s) and budgeted (700 ms at the time;
now 2 s, see "Flag time limit") on the webhook path and why hot state
lives in actors, not KV.

### Runtime logs (via `telnyx-edge logs parcel-hotline --json`, ingest lags ~1 min)

```json
{"ts":"2026-12-26T16:02:41.481Z","level":"info","event":"health_deep","request_id":null,"trace_id":null,"outcome":"ok","kv_ms":1089,"actor_ms":685,"mcp_ms":17,"duration_ms":1089,"error":null}
{"ts":"2026-12-26T16:02:47.114Z","level":"info","event":"webhook","request_id":"812c09b1-…","trace_id":null,"outcome":"rejected","reason":"public_key_not_configured","degraded":false,…}
{"ts":"2026-12-26T16:02:47.619Z","level":"info","event":"mcp_request","request_id":"5500b9cb-…","trace_id":null,"outcome":"rejected","reason":"mcp_token_not_configured","duration_ms":0}
{"ts":"2026-12-26T16:02:52.950Z","level":"info","event":"request","request_id":"e89231db-…","method":"GET","path":"/mcp","status":405,"duration_ms":0}
```

Request, webhook, mcp_request and health_deep lines all came back
byte-for-byte intact inside the platform log records (double-encoded JSON,
as spike 01 also observed).

## Live checks that were refused by design (fail-closed), and why

`telnyx-edge secrets add ...` is explicitly out of scope for this task and the
command is blocked in this environment, so neither `MCP_TOKEN` nor
`TELNYX_PUBLIC_KEY` exists. Both surfaces therefore refuse **every** request
with `503` + reason — the intended fail-closed behaviour for "secret not
configured". Consequently these paths are covered by unit tests only, not by
live curls:

- 401 on a *wrong* bearer token (vs 503) once `MCP_TOKEN` is set — auth.test.ts
- 401 on tampered/stale webhook signatures once `TELNYX_PUBLIC_KEY` is set —
  auth.test.ts (real Ed25519 keypair), webhook.test.ts end-to-end
- a 200 `{"dynamic_variables":{...}}` webhook response and live
  `tools/call` traffic — the tools themselves are tested in-process
  (mcp.test.ts drives initialize, tools/list and tools/call through the real
  SDK transport), but never over the network

After setting both secrets, re-ship (`telnyx-edge ship`), then:
`curl -sS -X POST $B/mcp -H "Authorization: Bearer $MCP_TOKEN" …` and a
signed webhook should be retried to confirm 200s end-to-end.

## Conversation id

**What was assumed (wrongly).** Specs 03 and 10 said Telnyx sends
`params._meta.telnyx_conversation_id` with every tools/call, so the backend
could key its `CallSession` actor straight on it; the first live chat
traffic against the deployed backend refused every tool with
`no_conversation`.

**What was measured** (probe on a real Telnyx tool call, `spikes/spike-mcp`;
the spike's MCP server got an extra probe log line and a temporary test
`extra_meta`):

- Telnyx sends **no** `params._meta` at all by default — the requests from
  real assistant conversations arrived with no `_meta`.
- The MCP server setting `extra_meta` (an object; absent from the docs) is
  copied into `params._meta` on every tool call, with `{{variables}}` filled
  per conversation. Configured
  `{"conv":"{{telnyx_conversation_id}}","unset":"{{no_such_variable}}","caller":"{{telnyx_end_user_target}}"}`,
  the tools/call arrived with
  `"conv":"cfc5aeac-1f7a-4ab9-82f3-58557c882cd6"` — the exact conversation
  id, a UUID.
- A variable with no value arrives as its **literal text**: over chat the
  test line shows `"caller":"{{telnyx_end_user_target}}"` and
  `"unset":"{{no_such_variable}}"` verbatim. Without a guard, every chat
  caller would share one session named `{{telnyx_conversation_id}}` and one
  verification would unlock parcels for everyone.

Probe line (from `telnyx-edge logs` on the spike, trimmed):

```
{"event":"probe","rpc":"tools/call","meta":{"conv":"cfc5aeac-1f7a-4ab9-82f3-58557c882cd6","unset":"{{no_such_variable}}","caller":"{{telnyx_end_user_target}}","literal":"x"}}
```

**The fix (spec 14).**

- Assistant: `mcpServerPayload()` sets `extra_meta` with
  `telnyx_conversation_id: "{{telnyx_conversation_id}}"`,
  `telnyx_call_control_id: "{{call_control_id}}"` and
  `telnyx_end_user_target: "{{telnyx_end_user_target}}"`.
- Backend: one helper (`src/meta.ts` `usableValue`) reads each `_meta` value
  and each webhook payload field — null for a non-string, an empty string or
  anything containing `{{`/`}}` — and `usableConversationId` additionally
  requires a UUID. Unusable ids answer `reason:"no_conversation"` and never
  touch a `CallSession`; a placeholder caller never reaches `CallerProfile`
  (`tests/conversation-id.test.ts`). The webhook applies the same rules
  (minus the UUID rule for `call_control_id`).
- Logging: `conversation_id` and `call_control_id` (null when absent) on
  every `mcp_request` and `tool_call` line, which joins the logs of one call
  with the webhook (it only knows `call_control_id` on a phone call), and an
  error-level `conversation_id_missing` when an authenticated `tools/call`
  lacks a usable id.
- Spoken numbers are parsed as words ("em pee 1 double 0 2" → `MP1002`,
  "five two nine double seven six" → `529776`), strictly: an unknown word
  gives null, never a partial number.

**Spec 15 correction — the reserved names.** Saving spec 14's config to the
live API failed with

```
400 extra_meta key 'telnyx_conversation_id' is reserved and cannot be set.
Reserved keys: telnyx_conversation_id, progressToken, and the telnyx_* prefix.
```

so the telnyx_* key names cannot be set by us at all; the platform may set
`telnyx_conversation_id` itself on voice (not yet measured; on chat it does
not — measured, all chat traffic arrived with no telnyx_conversation_id).
Fix: the assistant's
`extra_meta` keys are now `hotline_conversation_id`,
`hotline_call_control_id` and `hotline_end_user_target` (values unchanged;
`assistant/validate.ts` rejects progressToken / telnyx_* keys so a deploy can
never hit the 400 again), and the backend reads the usable `telnyx_*` value
first, else the usable `hotline_*` value — same checks for both — logging
`conversation_id_source` (`telnyx`, `hotline` or null) on `mcp_request`.

## Spec 16: current-slot listing + live metrics (backend only, not shipped)

Date: 2026-12-27. Per the spec this change was **not deployed** ("Do not
ship"), so nothing below was verified against the live URL; everything was
verified with the unit suite (`npm test`, 106 tests) and `npx tsc --noEmit`,
both green. In particular the `Metrics` binding exists only in
`telnyx.toml`/`telnyx-env.d.ts` (via `telnyx-edge types`, which only
regenerates the local env d.ts — no ship happened):

```
$ telnyx-edge types
✓ Generated binding types for 6 binding(s) at telnyx-env.d.ts
    env.PARCEL → ActorNamespace<Parcel>
    env.DELIVERY_SLOT → ActorNamespace<DeliverySlot>
    env.CALLER_PROFILE → ActorNamespace<CallerProfile>
    env.CALL_SESSION → ActorNamespace<CallSession>
    env.METRICS → ActorNamespace<Metrics>
    env.FLAGS → KvNamespace
```

### Item 1 — list_delivery_slots no longer offers the booked window

`list_delivery_slots` filters the parcel's own booked slot out of the
candidate windows before filling its three offers, so the caller is offered
up to three *other* windows. The result now always carries
`current_slot_label` (null when nothing is booked, the slot's spoken label
otherwise), and `say` mentions it when set ("You're already booked for
Monday the 28th, morning. I have these other delivery windows: …").
`hold_slot`/`confirm_reschedule` on the parcel's own slot stay idempotent
(`already_booked` / `idempotent`). Tests
(`tests/spec16-slots-metrics.test.ts`): booked slot omitted, still three
offered, label in result and say, null when unbooked.

### Item 2 — the Metrics actor

New `Metrics` StatefulActor (class exported from `src/index.ts`, binding
`METRICS` in `telnyx.toml`, single instance named `"global"` via
`idFromName`), keeping per-minute buckets for the last 60 minutes with,
per `kind:name` (`webhook:variables`, `mcp:<tool>`, `mcp:unauthorized`,
`dep:kv`, `dep:actor`): count, errors, refused and an 11-bucket latency
histogram (edges 10/25/50/100/250/500/1000/2500/5000/10000 ms, open top
bucket). Pure logic in `src/actors/metrics.ts` (`applyRecord`,
`purgeBuckets`, `percentile`, `aggregate`), tested directly the same way
as the other actors' pure functions.

**Wait: which was used — nothing.** The spec says "use the platform's
waitUntil if the runtime types offer it (check node_modules)". Checked:
`rg -l waitUntil backend/node_modules/@telnyx/` → no match
(`@telnyx/edge-runtime` 0.16.2 has no `waitUntil` anywhere in its dist
typings; the only node_modules hits are unrelated AWS-SDK waiter types);
the platform docs dump (`developers.telnyx.com/public/llms/compute-full.txt`)
also has no `waitUntil`/`wait_until`; the fetch handler's types are
`(req, env)` with no execution-context argument. So there is **no
waitUntil**: the flush is a fire-and-forget promise
(`void client.record(...).then(log, log)` in `recordMetrics`,
`src/metrics.ts`), issued once per request after the response is ready
and never awaited — a failure is logged as `metrics_record_failed`, never
thrown, and the same freeze-the-container caveat as the flags background
refresh applies (a flush may occasionally be lost; the next one lands).

Recording is one Metrics actor call per request: samples accumulate in a
request-scoped `MetricsRecorder` (`dep:kv`/`dep:actor` from
`src/tools.ts` timedActor/flagsFor and the webhook's flag/profile calls;
`mcp:<tool>` per tools/call with `classifyToolResult`; `mcp:unauthorized`
at the bearer gate; `webhook:variables` on the webhook outcome), and
`src/index.ts` flushes them with one `record()` after building each
response; requests with no samples (health, 404s, 405s, tools/list, a
batch with nothing) make no call at all.

Classification, per the spec's list:

- **errors**: exceptions (tool exceptions surface as `internal_error`),
  5xx (webhook signature gate `public_key_*` 503s; `mcp:unauthorized`
  with 503 `mcp_token_not_configured`), `internal_error`,
  `flags_unavailable`, `no_conversation`, degraded webhooks
  (`degraded:true`), and dependency calls that failed/timed out or served
  nothing usable (`dep:kv`, `dep:actor`).
- **refused, not errors**: `mcp:unauthorized` 401s, webhook 401 signature
  rejects, and the business refusals — every ok:false whose reason is not
  an error kind (`not_verified`, `not_reschedulable`, `invalid_input`,
  `invalid_slot`, `full`, `hold_expired`, `reschedule_disabled`,
  `escalation_disabled`, …). verify_caller's ok:true
  `verified:"no"`/`"locked"` (wrong postcode / lockout) count as refused.
  That judgement call is mine; the spec lists only wrong postcode, but
  "locked" is the same business gate.

### Item 3 — GET /metrics.json

Served from `src/index.ts` (GET only; 405 otherwise; no auth): reads the
actor's `snapshot(now)` and answers
`{"last_5_minutes":{name:{count,errors,refused,p50,p95}},"last_60_minutes":{…}}`
with `Cache-Control: no-store`. Aggregates only — the actor state holds
names and counts, never a phone, tracking number or id (asserted in the
test). Percentiles are nearest-rank over the histogram with linear
interpolation inside the containing bucket (so exact answers are
deterministic); a percentile falling into the open-ended top bucket
reports the top finite edge. A failing actor answers 503
`{"error":"metrics_unavailable"}`.

### Item 4 — the voice `_meta` claim

`backend/README.md`, `backend/FINDINGS.md` and `assistant/README.md`
claimed the platform *sets* `telnyx_conversation_id` itself on voice; it
was never measured (only chat traffic was). All three now say "may set it
on voice; not yet measured" — the measured chat fact (it does not set it
there) is unchanged.

### What was not done

No ship/deploy: the new `METRICS` binding, route and tool changes are NOT
live, and nothing here was exercised against the real Telnyx runtime
(actor serialisation of the `Metrics` class, real `idFromName("global")`
dispatch, or metrics under live traffic). These remain to be verified on
the next permitted ship.

## Flag time limit

Date: 2026-12-27. The flag race lost against KV's real latency, so the
budgets were raised. Per the spec this change was **not deployed** ("Do not
ship"): the live function still runs the old 700 ms/1.2 s budgets until
the next permitted ship; the stale-serve and `stale_ms`, also not live,
are therefore unit-tested only. Verified with `npm test` (114 tests) and
`npx tsc --noEmit`, both green.

**Measurements** (from the spec; calls 65 s apart, so the flag cache is
cold as with real single callers): KV reads took 644, 685 and two hit our
700 ms limit (705, 711). So about half of ordinary calls ran `degraded`
on default flags, and three such calls in five minutes would raise a
false alarm. The limit is the cause, not KV: earlier reads measured about
1 s. Corroborated live on the still-old deployment:

```
$ curl -sS https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com/health/deep
{"ok":true,"checks":{"kv":{"ok":true,"ms":858},"actor":{"ok":true,"ms":21},"mcp_tools_list":{"ok":true,"ms":2}}}
```

858 ms — again past 700 ms and inside the new 2 s budget (the health/deep
reads recorded earlier in this file measured 984-1089 ms on the same
function).

**Changes**:

- `FLAGS_BUDGET_MS` 700 -> 2000; `WEBHOOK_BUDGET_MS` 1200 -> 2400. The
  assistant's webhook timeout is 3000 ms, so the answer still arrives
  inside it. The webhook race now uses `min(FLAGS_BUDGET_MS, remaining)`
  instead of a hardcoded 700.
- The wait is no longer repeated. `FlagsService.get` (webhook path)
  answers immediately when the cached value is older than 60 s but
  younger than 10 min (`source:"cache"`, `degraded:null`, new field
  `stale_ms` with the cache age) and refreshes in the background; only a
  cache that is empty or older than 10 min waits for KV. The
  `kv.flags` dependency log line carries `stale_ms` (and `kv_ms:0`)
  whenever the stale path is taken.
- The tool path (`getRequired`) is unchanged: freshness stays the 60 s
  `FLAGS_CACHE_MS` rule there — the tools are what enforce a
  switched-off feature, so it must take effect within 60 s. Only its
  `FlagsResult` carries `stale_ms` too (metadata, same decisions).
- Every comment explaining the old numbers was corrected: `src/flags.ts`,
  `src/webhook.ts`, `README.md` and the three earlier spots in this file.
- Tests (`tests/flag-budget.test.ts`): the new constants; a 750 ms cold KV
  read served by `get()`'s default budget and by the webhook without
  `degraded:true` (both lose against the old 700/1200 ms code); the 61 s
  stale window — immediate answer with `stale_ms` set, background refresh
  landing KV's new value for the next call (the old code waits for KV
  there instead); the exactly-10-min boundary, which still waits for KV;
  `getRequired` unchanged (a flag switched off in KV 61 s into a warm
  cache still bites on the tool path); and a webhook whose 61 s old cache
  answers without paying a 750 ms KV read.

## Other observations / caveats

- `FlagsService` background refresh fires after the response is produced; the
  platform may freeze the container first, so a cold cache may serve defaults
  for one request and only pick the KV value up on the next request. This is
  the documented trade-off ("wait at most 2 s" — 700 ms until the "Flag time
  limit" fix) and is deliberate. Since that fix the same applies to the
  stale serve: a 60 s-10 min old cache answers immediately and the refreshed
  value lands only on a later request.
- The platform probes `GET /` right after a rollout (logged 404 in my
  runtime logs) — that request is not mine.
- Verify-and-lock applies equally to unknown tracking numbers (a
  per-tracking-number actor stores failure counts), so postcode brute force
  over the voice channel is rate-limited the same way for unknown and known
  parcels, without leaking which is which.
- `verifyWebhookSignature` requires `Buffer.from(base64)` signatures of
  exactly 64 bytes and a two-sided ±5-minute timestamp window; a public key
  of any other length is a 503 (configuration problem), not a 401.
- Log lines never contain postcodes, tokens, signatures or full phone
  numbers (phones are masked to the last 4 digits; asserted in tests).

### Re-measured after the fix (26 Dec 2026)

The same four calls 65 s apart, on the deployed fix: 0 degraded (before: 2 of 4). KV reads in the log took 591 and
804 ms; the 804 ms read would have failed under the old 700 ms limit. A later call was answered from cache in 1 ms.

## Spec 26: case files in object storage (backend only, not shipped)

Built as specced: `[storage.cloudstorage.CASE_FILES]` in `backend/telnyx.toml`
(bucket `merlion-parcel-casefiles-a8fbb8bc`, `ap-southeast-1`), the outbox in
`CallSession` (ticket id + pending case file in one storage write, alarm for
now), and `GET /cases/<ticket_id>` with the `/mcp` bearer token. The alarm
writes `cases/<ticket_id>.json`, clears the entry, retries 5 s / 30 s / 2 min /
every 10 min, gives up past 24 h with a `case_file_gave_up` log line, and
records one storage span per attempt (ok | error, no file content).

### What was not run

- No ship/deploy: nothing here is live, and the storage binding was never
  exercised against the real runtime.
- **The binding in the alarm is unproven.** The Telnyx docs show
  `[storage.cloudstorage.*]` bindings used from function code (`env.<BINDING>`
  in the fetch handler). `CallSession.alarm()` reads the bucket from
  `this.env` inside a Stateful Actor — no doc shows that path. The README
  (backend, "Case files") says the same: the reviewer should test it live —
  deploy, call `create_escalation_ticket`, then `GET /cases/<ticket_id>`.
  If the binding is not injected into the actor's env, the alarm logs
  `case_file_retry`/`case_file_gave_up` and the ticket still stands.
- Alarm delivery timings under the real runtime (how the platform schedules
  actor alarms after failures) are also unmeasured; the backoff logic and
  give-up boundary are unit-tested against the same pure functions the
  handler uses.
