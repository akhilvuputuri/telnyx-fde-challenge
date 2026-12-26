# FINDINGS — Spec 10, parcel hotline backend

Date: 2026-12-26/27 · Function **parcel-hotline** · func id `a8fbb8bc-9a2e-4040-b3d7-8bcdd6d8108d`
Live URL: `https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com`

Everything below was actually run; outputs are pasted from the commands.
What did **not** work or could not be verified is listed at the end, plainly.

## What was built

One `telnyx.toml` umbrella project in `backend/` (not `func.toml`) with four
[[actors]] bindings (`PARCEL:Parcel`, `DELIVERY_SLOT:DeliverySlot`,
`CALLER_PROFILE:CallerProfile`, `CALL_SESSION:CallSession`), one KV binding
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
cached 60 s in memory (700 ms budget on the webhook path, defaults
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
exactly why the flags are cached (60 s) and budgeted (700 ms) on the webhook
path and why hot state lives in actors, not KV.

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

so the telnyx_* key names cannot be set by us at all; the platform sets
`telnyx_conversation_id` itself on voice (on chat it does not — measured,
all chat traffic arrived with no telnyx_conversation_id). Fix: the assistant's
`extra_meta` keys are now `hotline_conversation_id`,
`hotline_call_control_id` and `hotline_end_user_target` (values unchanged;
`assistant/validate.ts` rejects progressToken / telnyx_* keys so a deploy can
never hit the 400 again), and the backend reads the usable `telnyx_*` value
first, else the usable `hotline_*` value — same checks for both — logging
`conversation_id_source` (`telnyx`, `hotline` or null) on `mcp_request`.

## Other observations / caveats

- `FlagsService` background refresh fires after the response is produced; the
  platform may freeze the container first, so a cold cache may serve defaults
  for one request and only pick the KV value up on the next request. This is
  the documented trade-off ("wait at most 700 ms") and is deliberate.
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
