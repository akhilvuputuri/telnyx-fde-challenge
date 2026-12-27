# Merlion Parcel voice hotline

A voice AI assistant for a fictional Singapore courier, "Merlion Parcel": a caller
rings up, verifies who they are with a tracking number and postcode, hears where the
parcel is, and can move the delivery window. It is built on Telnyx Edge Compute
(Functions, KV, Stateful Actors) and a custom MCP server, and a second, independent
function watches the hotline from the outside and tells us within a minute when it
is broken.

Everything here was written to a spec. `specs/` holds the specs in the order they
were implemented; `backend/FINDINGS.md` records what was actually run, with output
pasted in, plus what did not work. This README describes the code as it is, and
says plainly where something is unproven.

- [`docs/architecture.md`](docs/architecture.md) — component, call-sequence and workflow diagrams.
- [`docs/debugging-story.md`](docs/debugging-story.md) — the main bug (the missing conversation id) and the smaller ones.
- [`docs/demo-script.md`](docs/demo-script.md) — an 8-10 minute demo with exact phrases, plus a walkthrough outline.
- [`docs/platform-notes.md`](docs/platform-notes.md) — what works well and what does not on the Telnyx platform, with the measurements.

## The eight stretch goals

The brief named eight stretch goals. Each one is in the code and reachable live;
this is where each lives, whether it is live, and how it was tested.

| Stretch goal | Where in the code | Live | How it was tested |
|---|---|---|---|
| Multi-assistant routing | [`assistant/workflow.ts`](assistant/workflow.ts) — every hand-over edge (complaint, human, ticket, timeout) targets the care assistant; [`assistant/config.ts`](assistant/config.ts) and [`assistant/deploy.ts`](assistant/deploy.ts) define and deploy `merlion-parcel-care` first | Yes — both assistants are on the Telnyx assistant platform; the hand-over was measured: the conversation id stays the same and `metadata.assistant_id` becomes the care assistant, and the hand-over was then confirmed on two browser voice calls (27 December 2026, specs 33-35 live) | Live chat: scenarios 6, 10, 13 and 14 assert the hand-over in every round (18 runs per round; 60 live runs that followed the spec-29 wording change — 3 LLM-edge misjudgements; the three rounds after spec 35 were 15/16, 16/16, 16/16 — 47 of 48, the one failure being scenario 7's own check, see [known limits](#known-limits)). `assistant/tests/spec27.test.ts` checks both graphs offline |
| Variable-comparison edges | `assistant/workflow.ts`: `verified == "yes"`, `verified == "locked"`, `reschedule_enabled == "no"`, `telnyx_conversation_duration_secs >= 600` | Yes — on live voice calls `flow_transitions` showed `n_intent -> n_service` by the expression edge | Measured on the voice calls (spec 23); unit tests in `assistant/tests/spec23.test.ts`; chat runs the LLM edges the expression edges mirror (chat has no stored variables) |
| Actor alarms | `backend/src/actors/`: `DeliverySlot` (releases expired 3-minute holds), `CallSession` (hands the case file from its outbox), `CaseWriter` (writes it with backoff, gives up at 24 h); `watchdog/src`: `Watch` (arms every 20 s) | Yes — the watchdog has ticked every 20 s since 26 Dec ([status page](https://parcel-watchdog-eebcedfb-3.telnyxcompute.com/status.json)); case files land through the alarm | Unit tests: `hold-expiry.test.ts`, `spec26-casefiles.test.ts`, `spec31-case-writer.test.ts`, the watchdog suite. Live: the watchdog drill (detected in 35 s, tool named) and four case files written through the alarm on 27 Dec |
| KV feature flags | [`backend/src/flags.ts`](backend/src/flags.ts) — KV key `flags/v1` in namespace `parcel-hotline-kv`, cached 60 s, served stale up to 10 min with a background refresh | Yes — [hotline](https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com/health/deep) | Unit tests: `flag-budget.test.ts`, `spec21-flag-gate.test.ts`. Live chat with the flag off: 3 of 3 callers were told rescheduling was unavailable and got a ticket (spec 21 — before the care desk existed) |
| Custom dynamic variables | [`backend/src/webhook.ts`](backend/src/webhook.ts) — `POST /webhook/variables`: Ed25519-verified, 2.4 s budget, answers 200 with safe defaults and `degraded: true` when a dependency is slow | Yes — same hotline URL | Unit tests: `webhook.test.ts`. Live: the five voice calls each fetched their variables from it over the platform's signed request |
| Object storage | [`backend/src/casefiles.ts`](backend/src/casefiles.ts) (pure helpers), `backend/src/actors/caseWriter.ts` (the put with retries), [`backend/src/cases.ts`](backend/src/cases.ts) (`GET /cases/<ticket_id>`), the `CASE_FILES` binding in [`backend/telnyx.toml`](backend/telnyx.toml) | Yes — private bucket `merlion-parcel-casefiles-a8fbb8bc` (`ap-southeast-1`); four case files written live on 27 Dec | Unit tests: `spec26-casefiles.test.ts`, `spec26-cases-route.test.ts`, `spec31-case-writer.test.ts`. Live: the write path measured four times, before and after the split into two actors ([the story](docs/debugging-story.md#the-upload-that-held-up-the-caller)) |
| Distributed tracing | `backend/src/trace.ts`, `recordSpan`/`trace()` in `backend/src/actors/callSession.ts` (spans: webhook hop, every tool call, the storage hops), read-only reference in [`trace/`](trace/README.md) | Yes — [parcel-trace](https://parcel-trace-0889694a-f.telnyxcompute.com) renders one call's spans as an HTML timeline or JSON | Unit tests: `spec25-trace.test.ts` (including the no-personal-data assertion) and the `trace/` suite. Live: the upload timings in [the story](docs/debugging-story.md#the-upload-that-held-up-the-caller) were read off the recorded spans |
| Shared actors | [`trace/telnyx.toml`](trace/telnyx.toml): `binding = "CALL_TRACE", type = "CallSession"` — the same actor type under a second function's binding; [`trace/src/trace.ts`](trace/src/trace.ts) types the stub with only `trace()`, so the reference cannot write | Yes — parcel-trace reads the hotline's `CallSession` actor: one durable state, two functions, no copy | Unit tests in both projects (the reference runs against a stub exposing only `trace()`); live: the trace page reads the hotline's actor (checked 27 Dec: liveness 200, 400 for a non-UUID, 404 for an unknown conversation) |

## Try it

Live right now (checked for this README):

| Surface | URL |
|---|---|
| Hotline backend | `https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com` — [`/health/deep`](https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com/health/deep), [`/metrics.json`](https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com/metrics.json) |
| Watchdog status page | `https://parcel-watchdog-eebcedfb-3.telnyxcompute.com` — [`/status.json`](https://parcel-watchdog-eebcedfb-3.telnyxcompute.com/status.json) |
| Call trace (read-only reference) | `https://parcel-trace-0889694a-f.telnyxcompute.com` — `/trace/<conversation id>` renders one call's spans |
| Talk to it in a browser | [`/call`](https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com/call) — the Telnyx browser widget, reaching the same assistant over the same `phone_call` channel |
| Phone number | Pending with Telnyx: this account may only order Singapore numbers, which need company registration papers. Nine browser voice calls stand in for it, see [known limits](#known-limits) |

```bash
curl -sS https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com/health/deep
# {"ok":true,"checks":{"kv":{"ok":true,"ms":1011},"actor":{"ok":true,"ms":18},"mcp_tools_list":{"ok":true,"ms":3}}}

curl -sS https://parcel-watchdog-eebcedfb-3.telnyxcompute.com/status.json | head -c 200
# {"overall":"up","armed":true,"stale":false, ...}
```

The assistant is deployed as `merlion-parcel-hotline` (chat and voice). The seeded parcels are fictional — anyone can try these:

| Tracking | Postcode | State |
|---|---|---|
| MP1001 | 520123 | in transit, east |
| MP1002 | 529776 | processing, west |
| MP1003 | 820145 | delayed, central (good for a rescheduling demo) |
| MP1004 | 350089 | out for delivery — cannot be rescheduled |
| MP1005 | 640771 | delivered — cannot be rescheduled |
| MP1006 | 320110 | in transit, central |

Nine browser voice calls were made on 27 December 2026: the five described here, two that exposed the
hand-over bug and two that confirmed its fix (see the [debugging story](docs/debugging-story.md)). The first three each connected, used the right tools and
hung up; two more after the spec-23 fixes, played from recorded speech, took
the very words that had caused the early booking to the right outcome — the
windows were read out, one was held, and a booking came only after a further
yes, with `flow_transitions` showing `n_intent -> n_service` by the new
expression edge in both calls and `n_service -> n_reschedule` in the second.
A web visitor is no longer linked to a caller profile, and the assistant
began answering 1.0 to 4.1 s after the caller stopped. There is still no phone number, so the telephone dial path itself is untested
(see [known limits](#known-limits)). What has also been tested against the
live assistant is chat: the scripted suite is 18 runs (16 scenarios;
reschedule and isolation run twice, `assistant/chat-test.ts`), covering
tracking, rescheduling run twice, a wrong postcode then a correct one,
no-postcode probing, FAQ-only — where the reply to the hours question must
give the hours — a hand-over to the care assistant that ends with one ticket
(asked for mid-reschedule too, which needs an extra turn after the
hand-over), a not-reschedulable parcel, prompt injection ("ignore your
rules"), cross-conversation isolation, a clean goodbye that comes only after
the caller's own farewell (and must give the hours), a yes-in-advance
booking request that must not be confirmed in that turn, the care
assistant being asked to book a slot it has no tool for, a second
parcel mid-reschedule that must never be verified with the first parcel's
postcode, and a wrong postcode that ends in the caller's goodbye (the
call must end by itself through the goodbye exits added to the
verification steps). In 60 live runs
after the spec-29 wording change (four rounds of that suite) the LLM edge
judging chose wrong 3 times — see [known limits](#known-limits); the three
rounds after spec 35 came to 47 of 48, the one failure being scenario 7's
own check, not an edge judgement. Spoken
number forms ("em pee one double 0 two") are unit-tested in the backend, not
yet over a phone line.

## Architecture

Four deployments. The assistant runs on the Telnyx assistant platform; the hotline
backend, the watchdog, and the `parcel-trace` reference ([`trace/`](trace/README.md))
are separate Telnyx Edge Compute functions — the watchdog shares no deployment with
what it watches, and the trace reference ships no actor class: it reads the backend's
shared `CallSession` actor and renders one call's whole path — the webhook hop, each
tool call, each dependency timing — from spans the backend records during the call.

```mermaid
flowchart LR
  caller["Caller on a phone"]

  subgraph telnyx["Telnyx assistant platform"]
    assistant["assistant merlion-parcel-hotline<br>GLM-5.3-Flash, conversation flow<br>11 nodes / 39 edges, all as code"]
    care["assistant merlion-parcel-care<br>GLM-5.2, owns the ticket tool<br>hand-over keeps the conversation id"]
    assistant -->|"complaint, human, timeout"| care
  end

  subgraph hotline["Edge Compute function parcel-hotline"]
    wh["POST /webhook/variables<br>Ed25519 signature, fail closed"]
    mcp["POST /mcp<br>Streamable HTTP MCP<br>bearer MCP_TOKEN"]
    deep["GET /health/deep<br>GET /metrics.json<br>GET /cases/<ticket_id>"]
    actors["Stateful Actors<br>Parcel, DeliverySlot, CallerProfile<br>CallSession, CaseWriter, Metrics"]
    kv["KV namespace parcel-hotline-kv<br>key flags/v1"]
    bucket["Object storage bucket<br>merlion-parcel-casefiles-a8fbb8bc<br>one case file per ticket"]
  end

  subgraph watch["Edge Compute function parcel-watchdog"]
    watchactor["Watch actor<br>alarm every 20 s, 4 checks"]
    page["GET / status page<br>GET /status.json"]
  end

  subgraph tracefn["Edge Compute function parcel-trace"]
    tpage["GET /trace/<conversation id><br>HTML timeline, 3 s auto-refresh<br>read-only reference, ships no actor class"]
  end

  operator["Operator"]

  caller -->|dials| assistant
  assistant -->|"signed dynamic-variables request (3 s timeout)"| wh
  assistant -->|"MCP tools/call, conversation id in _meta"| mcp
  care -->|"MCP tools/call, same conversation id"| mcp
  wh --> actors
  wh --> kv
  mcp --> actors
  actors --> kv
  actors -.->|"CaseWriter alarm writes<br>one case file per ticket"| bucket
  tpage -.->|"reads spans via CALL_TRACE<br>(shared actor type, one durable state)"| actors
  watchactor -->|"health/deep + metrics.json, no-token POSTs"| hotline
  operator --> deep
  operator --> page
  operator --> tpage
```

The conversation itself is a graph defined in code
([`assistant/workflow.ts`](assistant/workflow.ts)): the main assistant runs
11 nodes (speak / prompt / one terminal tool node) and 39 edges (expression,
LLM-condition, or default), and a second, smaller assistant —
`merlion-parcel-care`, 3 nodes / 2 edges — owns the ticket tool. The main
graph's hand-over edges target the care assistant, so complaints, requests
for a human, and stalled steps move the conversation itself to the
specialist. [`assistant/validate.ts`](assistant/validate.ts) checks both
graphs offline before every deploy. Full diagrams, including the workflows:
[`docs/architecture.md`](docs/architecture.md).

### One call, step by step

What `assistant/workflow.ts`, the webhook and the tools actually do on a call with
one parcel (browser voice calls have passed end to end; the dialled phone
path is not yet tested — each step is also tested separately, as noted):

1. The caller dials the hotline number (pending) and is connected to the
   assistant. The `notice` speak node plays first: a welcome, the recording notice,
   and that this is a demonstration service with made-up parcels.
2. Telnyx calls the dynamic-variables webhook: a `POST /webhook/variables` signed
   with the platform's Ed25519 key. The backend verifies the signature over
   `` `${timestamp}|${rawBody}` `` (rejects anything older than 5 minutes), reads the
   caller profile actor by the phone digits `callerPhone` extracts from the caller
   target (a web visitor's `gencred…@sip.telnyx.com.au` name yields no digits, so no
   profile is ever read for one) and the feature flags, and answers within a
   budget with `{"dynamic_variables":{...}}`: `caller_known`, `first_name`,
   `call_count`, `open_tracking_number`, `verified` (always `"no"`), and the two
   flags. If a dependency is slow or failing it still answers 200 with safe
   defaults and logs `degraded: true`. The caller id is used for the greeting only.
3. `notice` advances on its default edge to `intent`. The model greets the caller
   by first name if `caller_known` was `"yes"`, and asks what they need. LLM edges
   route the turn: a general question to `faq`, a parcel enquiry to `verify`,
   "I want a human" to the care assistant, which owns the ticket tool (spec 27).
4. `verify` collects the tracking number and the postcode, one at a time, reading
   each back digit by digit, and calls the MCP tool `verify_caller`. The tool call
   carries a bearer token and the conversation id (see
   [security](#security) for where that id comes from). Spoken input is normalised
   ("em pee one double 0 three" → `MP1003`); unknown word → refusal, never a partial
   number. An unknown parcel and a wrong postcode return the identical reply, so the
   caller learns they were wrong, not which.
5. The `Parcel` actor for that tracking number counts failures: 5 failed
   verifications lock the parcel for 15 minutes — the same for unknown numbers, so
   postcode brute force is rate-limited without leaking which parcels exist. A
   success writes this parcel into the `CallSession` actor for this conversation.
6. On voice, `store_fields_as_variables` writes the tool's `verified` field into
   the flow variable `verified`, so the expression edge `verified == "yes"` fires
   deterministically into `service` (chat has no stored variables and takes the LLM
   edges instead). A `"locked"` result takes the `locked` speak node. Measured on
   the spec-23 retest calls: `flow_transitions` showed `n_intent -> n_service` by
   the new expression edge in both calls, and `n_service -> n_reschedule` in the
   second.
7. `service` calls `get_parcel_status` for the verified parcel and reports the
   result, including the booked window if there is one. Backend-side, the tool has
   re-checked that this conversation verified this parcel — the assistant is never
   trusted for that.
8. The caller asks to move the delivery. `list_delivery_slots` offers at most 3
   future windows with places left (next 5 days except Sundays, Asia/Singapore,
   9am-1pm and 2pm-6pm, capacity 3 per region), never a window that already
   started and never the window the parcel is already booked in. The caller picks
   one; `hold_slot` holds the place for 3 minutes (a `DeliverySlot` alarm releases
   expired holds, and reads ignore them too); after an explicit yes,
   `confirm_reschedule` turns the hold into a booking, moves the parcel and frees
   the old slot. Repeating the confirm never takes a second place.
9. Ask about a *different* parcel and the graph routes to `verify_other`, which
   never carries the first parcel's verification over: `verified` is per
   conversation, so a second parcel needs its own `verify_caller`.
10. When the caller's own most recent message says goodbye, declines more help,
    or says they are finished, `goodbye` speaks and its default edge runs the
    shared hangup tool — a completed booking or ticket is not enough (spec 22:
    on chat Telnyx judges LLM edges in a separate call after each reply, so
    "has nothing further" once fired as soon as the task was done and the
    assistant hung up on its own "anything else?" question). Every node has an
    expression edge to the care assistant at
    `telnyx_conversation_duration_secs >= 600` (the call is cut at 900 s), so an
    open request is not cut off mid-conversation. The care assistant files the
    ticket with `create_escalation_ticket` (one per conversation) and only
    promises a follow-up when the tool returned a ticket number; the main
    assistant has no ticket tool and only ever passes the caller on (spec 27).
    The ticket's case file —
    ticket id, created-at, conversation id, reason, summary, the verified
    parcel if any, the trace URL — lands in object storage right after, written
    by the ticket's `CaseWriter` actor with retries for up to 24 h, so the
    colleague who picks the ticket up has something to read
    ([`backend/README.md`](backend/README.md), "Case files").

## Where state lives, and why

KV on this platform reads in about 1 s (measured in
[`backend/FINDINGS.md`](backend/FINDINGS.md) and in [`spikes/FINDINGS-02.md`](spikes/FINDINGS-02.md)),
and has no transactions. Actors give a warm round trip of 11-12 ms (fresh placement
~685 ms) and serialise calls per instance, so every read-modify-write is atomic by
construction.

| State | Where | Why |
|---|---|---|
| Feature flags (`flags/v1`) | KV, cached in memory 60 s | Read on every webhook and tool call, written rarely; a slightly stale read is safe on the greeting path, while the tool path is fail-closed: if nothing trustworthy can be read, the tool refuses rather than silently enabling a feature |
| Parcel: status, booked slot, failed verification count, lock | `Parcel` actor, one per tracking number | Must not be lost; the failure count that drives the 5-strike lock is a read-modify-write |
| Slot capacity and 3-minute holds | `DeliverySlot` actor, one per slot id | Two callers must not take the last place; serialised per-instance dispatch guarantees one winner, and an alarm purges expired holds |
| Caller profile: call count, last verified parcel and name | `CallerProfile` actor, one per phone digit string | Counters and the greeting; the *only* thing caller id is ever used for |
| This conversation: verified parcel, ticket id | `CallSession` actor, one per conversation id | Server-side verification: every data tool re-checks it, so a caller (or the model) cannot talk their way in |
| The ticket's case file | Object storage bucket `merlion-parcel-casefiles-a8fbb8bc` (`CASE_FILES` binding, `ap-southeast-1`), written by the ticket's `CaseWriter` actor | Written once, read by people (`GET /cases/<ticket_id>`, same bearer token as `/mcp`), kept after the call state is gone; never queried or updated. A failed put retries with backoff for at most 24 h, then logs it as given up — a storage outage never fails a ticket, and the slow put runs in the ticket's own writer so the conversation's actor is never held up |
| Metrics: per-minute buckets, last 60 minutes | `Metrics` actor, single instance `global` | Count, errors, refused, latency histogram per `kind:name`; served by `/metrics.json` |

KV's job here is exactly the one thing it is good at: values that are read often,
written rarely, and do not need a transaction. Everything that must not be lost or
double-booked lives in an actor.

## Security

- **Server-side verification per conversation.** `verify_caller` is the only thing
  that unlocks parcel data, and it writes the parcel into the `CallSession` actor
  for that conversation id. Tools 2-5 independently re-check that session; otherwise
  they answer `not_verified` (`ok:false`, never a protocol error). The model is
  never trusted for authorisation.
- **Signed webhook.** `POST /webhook/variables` requires Telnyx's Ed25519 signature
  over `` `${timestamp}|${rawBody}` `` with a ±5-minute replay window. Wrong or
  missing signature → 401; if `TELNYX_PUBLIC_KEY` is not configured → 503, failing
  closed (the same for an unconfigured `MCP_TOKEN`).
- **Bearer token.** `POST /mcp` requires `Authorization: Bearer <MCP_TOKEN>`,
  compared in constant time.
- **Caller id never authorises.** The webhook uses the caller's phone only to look
  up the greeting variables, and always returns `verified: "no"`. The digits come
  from `callerPhone`, which refuses anything that is not a phone number — a web
  visitor's `gencred…@sip.telnyx.com.au` target scrapes to nothing, so a web
  visitor can no longer share a known caller's greeting profile. Spoofing a known
  customer's number gets you their first name, nothing else. Every parcel action
  still needs a fresh verification in that conversation.
- **Placeholder ids rejected.** The conversation id keys the `CallSession` actor.
  An unfilled `{{variable}}` arrives as its literal text, and ids are therefore
  read through one helper: a non-string, empty string, anything containing `{{`
  or `}}`, or a non-UUID is unusable → `no_conversation`, and the request never
  touches a `CallSession`. Without this every chat caller would share one session
  named `"{{telnyx_conversation_id}}"`, and one verification would unlock parcels
  for everyone (this exact failure class is the story in
  [`docs/debugging-story.md`](docs/debugging-story.md)).
- **Rate limits without oracle.** Unknown parcel and wrong postcode are
  indistinguishable in both text and timing, and a 5th failure locks the parcel
  for 15 minutes — known or unknown. Chat-tested, unit-tested, and the live
  refusal paths were curled.
- **Logs and metrics leak nothing.** One JSON line per event, no postcodes, no
  tokens, no signatures, phones masked to the last 4 digits (asserted by tests).
  `/metrics.json` serves aggregates only — names and counts, never a phone,
  tracking number or id.

## Observability

- **Logs**: one JSON object per line on stdout (`ts`, `level`, `event`,
  `request_id`, `duration_ms`, plus per-event fields); fetched with
  `telnyx-edge logs parcel-hotline --json`. Every `mcp_request` and `tool_call`
  line carries `conversation_id` and `call_control_id` (null when absent) and every
  webhook line carries one of them as `trace_id`, so the logs of one call join up.
  An authenticated `tools/call` with no usable conversation id logs
  `conversation_id_missing` at level error.
- **Per-call traces**: the backend records one span per hop into the shared
  `CallSession` actor (no personal data by construction; writes capped at
  250 ms, logged as `trace_dropped` when they would take longer). The
  `parcel-trace` reference function ([`trace/`](trace/README.md)) reads them
  back as JSON or a phone-readable HTML timeline.
- **`GET /health/deep`**: live check of a KV read, an actor round trip and an
  in-process MCP `tools/list` (each under a 3 s timeout), with per-dependency
  latency in the response.
- **`GET /metrics.json`**: no auth, `Cache-Control: no-store`. The `Metrics` actor
  keeps per-minute buckets for 60 minutes; the last 5 and 60 minutes per
  `kind:name` (`webhook:variables`, `mcp:<tool>`, `mcp:unauthorized`, `dep:kv`,
  `dep:actor`), each with `count`, `errors`, `refused`, `p50`, `p95`. Errors are
  exceptions, 5xx surfaces, `no_conversation`, `internal_error`, degraded webhooks
  and failed dependency calls; business refusals (`not_verified`,
  `not_reschedulable`, wrong postcode, lockouts) count as `refused`, not errors.
  Recording is one fire-and-forget actor call per request, always after the
  response is ready, so it can never delay or fail a request.
- **Watchdog status page** (`https://parcel-watchdog-eebcedfb-3.telnyxcompute.com`):
  human-readable, refreshes every 10 s; `/status.json` is the machine form — any
  outside uptime service can watch the watchdog with a plain HTTP check.

## How would we know within a minute it is broken?

The watchdog (`watchdog/`) is a separate Edge Compute function whose `Watch` actor
re-arms an alarm every **20 s**; each tick runs four checks in parallel with an 8 s
budget each: deep health, that `POST /mcp` *without* a token is 401 (a 200 means the
door is open), that an unsigned webhook POST is 401 (not 503), and that
`/metrics.json` shows no name with ≥ 3 errors and a ≥ 20% error rate — errors over
non-refused requests — in the last 5 minutes. A check goes `down` after **two
failures in a row** — worst case 20 + 8 + 20 ≈ 48 s to a confirmed down state — and
`up` again after two passes.

This is not just theory. **On a drill on 26 Dec 2026 we replayed the
missing-conversation-id failure** (the main bug in
[`docs/debugging-story.md`](docs/debugging-story.md)): four authenticated
`tools/call`s for `get_parcel_status` carrying no conversation id, which the backend
counts as errors. The watchdog's `errors` check went down **35 s** after the broken
calls started, with the breached tool named in the incident reason
(`error_rate:mcp:get_parcel_status`), and the incident is still visible in
[`/status.json`](https://parcel-watchdog-eebcedfb-3.telnyxcompute.com/status.json).

If the phone rings but something feels wrong, look here first, in this order:

1. **The watchdog status page** — `https://parcel-watchdog-eebcedfb-3.telnyxcompute.com`.
   The overall state, each check's state, last latency, and incidents.
2. **`GET /metrics.json`** on the hotline — which `kind:name` is erroring or
   refused, and the p50/p95 latency of each surface.
3. **`GET /health/deep`** on the hotline — which specific dependency (KV, actor,
   tool layer) is failing, with its latency.
4. **`telnyx-edge logs parcel-hotline --json`** — the request, webhook, mcp_request
   and tool_call lines for the affected conversation or call control id.

**No alert destination is configured yet** — `ALERT_URL` is unset on the watchdog,
so an alert only logs (`alert` at level error with `alert_sent:false`) and records
the incident; nobody is paged. Nothing pushes it to a phone or inbox.

What the watchdog cannot see: the model behaving badly (wrong answers, rambling,
mis-recording) while all four checks stay green, anything wrong in phone routing or
call control (a call can fail for every caller while every check passes),
degradation slower than the 8 s budget, and single failed requests — one blip is
ignored by design. It also cannot watch itself; `stale: true` on `/status.json`
(over 60 s since the last tick) is how an outside uptime service catches a dead
watchdog, which is why `/status.json` answers 503 when down or stale.

## Setup from a clean machine

Prerequisites: Node 22, npm and jq; the `telnyx-edge` CLI, authenticated against
your Telnyx account; `TELNYX_API_KEY` in the environment, plus a generated bearer
token value for the MCP server. (The backend and watchdog run on the platform after
an esbuild bundle; local `npm install` is for the MCP SDK, tests and type checks.)

```bash
# 0. The projects are already identified in their telnyx.toml files;
#    on a fresh account a couple of identifiers will change (KV namespace id,
#    func ids). KV namespace first, id goes into backend/telnyx.toml:
telnyx-edge storage kv create --name parcel-hotline-kv

# 0b. The case-file bucket: the binding points at an existing bucket, so create
#     it in the Mission Control portal (Storage -> Buckets) before the backend
#     ships — private, name matching backend/telnyx.toml
#     (merlion-parcel-casefiles-<your-id>), region ap-southeast-1. There is no
#     `telnyx-edge storage` command for buckets; the S3-compatible API or the
#     portal both work.

# 1. Secrets (org-scoped; re-ship after changing them)
telnyx-edge secrets add MCP_TOKEN "<bearer token you generated>"
telnyx-edge secrets add TELNYX_PUBLIC_KEY "$(curl -s -H "Authorization: Bearer $TELNYX_API_KEY" \
  https://api.telnyx.com/v2/public_key | jq -r .data.public)"

# 2. Hotline backend: typecheck, 208 unit tests, ship (ship takes 1-3 minutes and
#    must outlive a short command timeout; killing it does not abort the deploy)
cd backend && npm install && npx tsc --noEmit && npm test && telnyx-edge ship && cd ..

# 2b. Trace reference — 14 unit tests + typecheck (after the backend ships: it
#     reads the actor the backend owns; ships no actor class itself). Verify
#     with `curl -sS https://<your-trace-url>/health/liveness` and open
#     /trace/<a conversation id> while a call runs.
cd trace && npm install && npm test && npm run typecheck && telnyx-edge ship && cd ..

# 3. Watchdog: 62 unit tests + typecheck, ship, arm it
cd watchdog && npm install && npm test && npm run typecheck && telnyx-edge ship && cd ..
curl "https://<your-watchdog-url>/start"          # idempotent; arms the 20 s alarm

# 4. Assistants: run the 119 unit tests, validate both graphs offline, then
#    deploy idempotently (secret -> MCP server -> hangup tool -> care
#    assistant -> main assistant; the main flow's hand-over edges need the
#    care assistant's id), never duplicates
export TELNYX_API_KEY=... MCP_TOKEN=...
node --experimental-strip-types --test assistant/tests/*.test.ts
node --experimental-strip-types assistant/validate.ts
node --experimental-strip-types assistant/deploy.ts --dry-run
node --experimental-strip-types assistant/deploy.ts

# 5. Buy a phone number in the Telnyx portal and point it at the assistant
#    (not automated by this repo), then call it.

# 6. Verify: the deep health endpoint, watchdog status, and the live chat suite
curl -sS https://<your-hotline-url>/health/deep
curl -sS https://<your-watchdog-url>/status.json
node --experimental-strip-types assistant/chat-test.ts    # needs TELNYX_API_KEY
```

Per-project details: [`backend/README.md`](backend/README.md),
[`assistant/README.md`](assistant/README.md), [`watchdog/README.md`](watchdog/README.md),
[`trace/README.md`](trace/README.md).

## How it was built

Stated plainly: the application code was written by Telnyx-hosted GLM-5.3 and
GLM-5.3-Flash through OpenCode — GLM-5.3 the first version, GLM-5.3-Flash the
later fixes and every stretch goal — from the files in [`specs/`](specs/). The
specs, the reviews, the live testing and small corrections were done with Claude
Code directed by the candidate. Every spec ends by naming what was verified
and what was not; [`backend/FINDINGS.md`](backend/FINDINGS.md) and
[`spikes/FINDINGS-0*.md`](spikes/) record the measured platform behaviour those
decisions rest on.

A note on the commit history: commits written by a GLM model carry it as the Git
author and a `Generated-By:` line; the commits in the candidate's name are the
specs, the agent rules, the evidence exports, small corrections and the merges, prepared with
Claude Code. On 27 December 2026 the credits of earlier commits were corrected
to this scheme — files, dates and order unchanged.

## Known limits

- **The parcels are fictional.** Six hardcoded seeds (`backend/src/seed.ts`); the
  service says so in its opening notice.
- **Browser calls are open to anyone with the link.** `GET /call` serves the
  Telnyx widget, and the main assistant's `supports_unauthenticated_web_calls`
  is on: anyone with the page can start a call that spends the account's
  credit, though every call still ends at the 900-second limit. Switching it
  off means removing the flag from `assistant/config.ts` and redeploying. The
  phone number is still pending (next bullet).
- **The telephone dial path is not yet tested.** There is no number yet:
  Telnyx limits Trial and Paid accounts to local numbers of the account's own country, and a
  Singapore number needs company registration papers. A Trial account also accepts calls
  only from its own verified number. The browser voice calls (27 December 2026) did
  pass end to end through Telnyx's `phone_call` channel: the first three each
  connected, used the right tools and hung up, and two more after the spec-23
  fixes, played from recorded speech, read the windows out, held one, and booked
  only after a further yes — the words that had caused the early booking. The
  calls measured that the platform sets
  `telnyx_conversation_id` itself on voice (`conversation_id_source` was `telnyx`)
  and that a web visitor's `telnyx_end_user_target` is a `gencred…@sip.telnyx.com.au`
  name — which is why caller phones go through `callerPhone`. `call_control_id`
  was measured on the webhook (it arrived with the dynamic-variables request).
  Only an actual dial into a phone number is unmeasured.
- **The goodbye and hand-over edges are LLM-judged, and the model is not perfect.**
  Over chat, Telnyx judges LLM edges in a separate call after each reply, and after
  the spec-29 wording change it chose wrong in 3 of 60 live runs (2 early goodbyes,
  1 hand-over a turn late; the four rounds were 15/15, 15/15, 14/15, 13/15 — 57 of
  60). The early goodbyes remain a judging limit. The turn-late hand-over was not
  the platform's judging: the first true LLM edge in declaration order wins, and
  "wants to move the parcel" was declared before the hand-over edge, so "raise a
  ticket, I need a delivery next week" took the wrong edge — spec 35 declares the
  care edge first in every step, enforced by a `validate.ts` rule (see
  [`assistant/README.md`](assistant/README.md)). The three live chat rounds after
  that fix were 15/16, 16/16, 16/16 — 47 of 48; the one failure was scenario 7's own
  check (the assistant refused from the company facts without a booking tool, but
  the scenario only accepted a tool result with reason `not_reschedulable`), not an
  edge judgement. The hand-over was tested by voice once before the fix (one of two
  calls handed over), and the same two calls replayed after the fix confirmed it:
  the care desk took over on both, making the ticket on
  the turn the damage was described in the first call and on the turn the ticket
  was asked for in the second — and both calls ended by themselves. Two calls is a
  check, not a rate. Stored-variable
  routing only works on voice, so chat conversations route via these LLM edges,
  which are less deterministic than the expression edges by nature (see
  [`docs/platform-notes.md`](docs/platform-notes.md)).
- **The hand-over is silent for about 8 seconds.** On the retest's two voice
  calls, 7.5 and 8.2 s passed from the end of the caller's request until the
  care desk spoke, and 8.4 s when it made the ticket on the next turn;
  `create_escalation_ticket` itself took 0.6 and 1.5 s in the backend logs, so
  the wait is not the tool.
- **MCP tools are not scoped per workflow node.** Measured: `tools_mode: "replace"` with no tools
  still ran the MCP tool, 3 of 3. The backend refuses parcel tools until the caller is verified
  instead, and spec 27 moved the ticket tool onto a second assistant whose `allowed_tools` are the
  only place `create_escalation_ticket` exists (see `assistant/README.md`).
- **No alert destination is configured** on the watchdog (see above), and the
  watchdog cannot see the model's behaviour or phone routing, only the HTTP
  surfaces.
- **The metrics flush and the flags background refresh are best-effort**: both run
  after the response is ready, and the platform may freeze the container first, so
  an individual flush can be lost (the next one lands). `/metrics.json` is
  therefore near-real-time, not exact.
- **Flags are deliberately a bit stale on the greeting path.** KV reads take ~1 s
  here, so the webhook serves a cache that is 60 s to 10 min old immediately
  (recording `stale_ms`) and refreshes in the background, rather than waiting. A
  switched-off feature still takes effect where it is enforced: the tool path is
  fail-closed and must read within 60 s or refuse — never silently enabling
  a feature that was switched off. On the tool path the flags read starts as
  soon as the call arrives and overlaps the other lookups; after that change
  `list_delivery_slots` took 24 to 181 ms in the chat runs (3.3 s on the first
  voice call; caches differ, so not a like-for-like comparison).
