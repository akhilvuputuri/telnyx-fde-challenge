# Architecture

Four moving parts: the Telnyx assistant (defined as code in `assistant/`), the
hotline backend (one Telnyx Edge Compute function, `backend/`), the watchdog
(a second Edge Compute function, `watchdog/`, that watches the backend from
the outside), and `parcel-trace` (`trace/`), a third Edge Compute function
that renders one call's spans from the shared actor. Everything below is what
the code does; where a behaviour was measured rather than assumed,
[`backend/FINDINGS.md`](../backend/FINDINGS.md) has the measurement.

## Component diagram

```mermaid
flowchart TB
  caller["Caller on a phone"]

  subgraph platform["Telnyx assistant platform"]
    direction TB
    flow["assistant merlion-parcel-hotline<br>model GLM-5.3-Flash, telephony enabled<br>conversation flow: 11 nodes / 39 edges<br>allowed_tools: the five parcel tools, no ticket tool"]
    careflow(["assistant merlion-parcel-care<br>model GLM-5.2, voice Telnyx.Bayan.Amanda<br>flow: c_care / c_goodbye / c_hangup<br>allowed_tools: create_escalation_ticket, get_parcel_status"])
    dynvars["dynamic_variables defaults<br>assistant-side, identical to the webhook's safe defaults"]
    mcpclient["MCP client merlion-parcel-mcp (both assistants)<br>extra_meta hotline_conversation_id, hotline_call_control_id, hotline_end_user_target"]
  end

  subgraph hotline["Edge Compute function parcel-hotline"]
    direction TB
    wh["POST /webhook/variables<br>Ed25519 signature, timestamps within 5 minutes"]
    mcp["POST /mcp<br>Streamable HTTP MCP, JSON responses, no session<br>bearer MCP_TOKEN, constant-time compare"]
    health["GET /health, GET /health/deep<br>GET /metrics.json<br>GET /call (browser call page)"]
    subgraph state["Stateful Actors + KV"]
      direction TB
      parcel["Parcel actor<br>(one per tracking number)<br>status, slot, failure count, 15 min lock"]
      slot["DeliverySlot actor<br>(one per slot id)<br>capacity 3, 3 min holds, alarm expiry"]
      cprofile["CallerProfile actor<br>(one per phone digits)<br>call count, last verified parcel, name"]
      session["CallSession actor<br>(one per conversation id)<br>verified parcel, ticket,<br>case-file outbox + hand-off alarm"]
      writer["CaseWriter actor<br>(one per ticket id)<br>the slow object-storage put,<br>its retries and give-up"]
      bucket["Object storage bucket<br>merlion-parcel-casefiles-a8fbb8bc<br>one case file per ticket"]
      mactor["Metrics actor<br>(single instance: global)<br>per-minute buckets, last 60 min"]
      kv["KV namespace parcel-hotline-kv<br>key flags/v1, cached in memory 60 s"]
    end
  end

  subgraph watch["Edge Compute function parcel-watchdog"]
    direction TB
    wactor["Watch actor (single instance: global)<br>alarm every 20 s, 4 checks in parallel<br>down after 2 fails, up after 2 passes<br>200 ticks / 50 incidents kept"]
    wpage["GET / status page (HTML, 10 s refresh)<br>GET /status.json (200 up, 503 down or stale)<br>GET /start (idempotent arm)"]
  end

  subgraph tracefn["Edge Compute function parcel-trace"]
    direction TB
    tpage["GET /trace/<uuid> (HTML timeline, 3 s auto-refresh)<br>GET /trace/<uuid>.json<br>GET /health/liveness, /readiness"]
  end

  operator["Operator"]
  secs["Org secrets<br>MCP_TOKEN, TELNYX_PUBLIC_KEY<br>(injected at deploy time)"]

  caller -->|"dials the hotline number"| flow
  flow -->|"complaint, ticket, human, timeout: hand-over edge<br>same conversation id, care assistant takes over"| careflow
  flow -->|"signed dynamic-variables request, 3 s timeout"| wh
  flow -->|"MCP tools/call, conversation id arrives via extra_meta in _meta"| mcp
  careflow -->|"MCP tools/call, same conversation id"| mcp
  wh --> cprofile
  wh --> kv
  mcp --> parcel
  mcp --> slot
  mcp --> session
  mcp --> kv
  mcp --> mactor
  wh --> mactor
  session -.->|"alarm hands the pending case file<br>to the ticket's CaseWriter"| writer
  writer -.->|"alarm writes cases/<id>.json<br>(retries up to 24 h, then gives up)"| bucket
  tpage -.->|"reads spans through CALL_TRACE<br>(same actor type, one durable state)"| session
  wactor -->|"GET /health/deep, GET /metrics.json<br>POST /mcp with no token, unsigned POST /webhook/variables"| health
  wactor -.->|"ALERT_URL is not configured: alerts are logged only"| operator
  operator --> health
  operator --> wpage
  operator --> tpage
  secs -.-> mcp
  secs -.-> wh
```

Notes on the component diagram:

- Two assistants run the same hotline: `merlion-parcel-hotline` handles the
  parcel journeys and may not create tickets, while `merlion-parcel-care`
  owns the ticket tool. The main assistant's hand-over edges target the care
  assistant directly — measured (spec 27): an edge target of type `assistant`
  moves the conversation, the conversation id stays the same, and the
  conversation's `metadata.assistant_id` becomes the care assistant — so the
  caller keeps their conversation and each assistant's `allowed_tools` hold
  where the model can be trusted to stay in its lane.
- The ticket's case file (spec 26) lives in the private bucket
  `merlion-parcel-casefiles-a8fbb8bc`, written once by the ticket's
  `CaseWriter` actor (spec 31: an outbox in two hops — the `CallSession`
  ticket write also queues the file and hands it to `CaseWriter.enqueue`,
  and the writer's alarm does the bucket put with backoff for at most 24 h
  before giving up — the slow put never runs on the conversation's own
  actor), and read back with the `/mcp` bearer token by
  `GET /cases/<ticket_id>`.
- The assistant attaches two things to every conversation: its assistant-level
  `dynamic_variables` (identical to the webhook's safe defaults, so a webhook
  timeout changes nothing) and the MCP server settings. `extra_meta` is the
  measured way the conversation id reaches the backend: Telnyx sends no
  `params._meta` by itself on chat (measured; on voice the platform sets it —
  measured on 27 December 2026, `conversation_id_source` was `telnyx`), and
  `{{variables}}` the platform cannot fill arrive as their
  literal text, so the backend pattern-matches and rejects placeholders.
- `parcel-trace` (`trace/`) ships no actor class. Its `telnyx.toml` binds the
  same actor type under its own binding name (`CALL_TRACE` → `CallSession`),
  and the stub type in its code exposes only `trace()`, so the reference
  cannot write even by accident. Both functions talk to one durable actor and
  its state — no copy, no sync, no second store: a write through the backend's
  binding is visible to a read through this binding immediately.
- The watchdog talks only to the hotline's public URLs — the same paths a caller's
  assistant would use — and shares no deployment with it. `/status.json` answering
  503 when down or stale is what an outside uptime service can watch.
- Secrets are org-scoped and injected as plain environment variables at deploy
  time; both guarded endpoints fail closed with 503 while a secret is missing.

## Call sequence diagram

One call: greeting, verification, status, and a window move for `MP1003`. The
platform names and edge conditions come from `assistant/workflow.ts`; the tool
behaviour from `backend/src/tools.ts`.

```mermaid
sequenceDiagram
    autonumber
    participant C as Caller
    participant A as Assistant (Telnyx)
    participant H as Hotline backend (parcel-hotline)
    participant S as Actors and KV

    C->>A: dials the hotline number
    A->>A: notice speak node: welcome, recording notice, demo notice
    A->>H: POST /webhook/variables (Ed25519-signed)
    H->>H: verify signature over timestamp + raw body (5 min window)
    par dependencies in parallel, under the response budget
        H->>S: CallerProfile.touch(phone digits)
        S-->>H: call count, first name, last verified parcel
    and
        H->>S: flags read (KV flags/v1, memory cache 60 s)
        S-->>H: reschedule_enabled / escalation_enabled
    end
    H-->>A: 200 dynamic_variables, verified always "no"<br>degraded: still 200 + safe defaults + degraded log
    A->>C: intent node: greeting (first name only if caller_known) and one question
    C->>A: "I'd like to change the delivery for parcel em pee one double 0 three"
    A->>H: tools/call verify_caller(tracking_number, postcode)<br>bearer MCP_TOKEN, conversation id in params._meta
    Note over H,S: placeholder or non-UUID id -> no_conversation,<br>the CallSession actor is never touched
    H->>S: Parcel actor: compare postcode, count failures
    S-->>H: verified yes (5 failures would lock for 15 min)
    H->>S: CallSession verify(MP1003) for this conversation id
    H-->>A: ok true, verified yes, say sentence, first_name
    A->>A: on voice store_fields_as_variables sets the flow variable verified=yes
    A->>A: expression edge verified == yes fires deterministically
    A->>H: tools/call get_parcel_status(MP1003)
    Note over H,S: every data tool re-checks the CallSession actor<br>server-side irrespective of what the model claims
    H->>S: CallSession check, then Parcel read
    H-->>A: ok true, status delayed, region central
    A->>C: spoken summary in plain words
    C->>A: "Can we move it to another day?"
    A->>H: tools/call list_delivery_slots(MP1003)
    H-->>A: up to 3 future windows with places left<br>never the window already booked, current_slot_label included
    C->>A: "Tuesday morning please"
    A->>H: tools/call hold_slot(MP1003, slot id)
    H->>S: DeliverySlot: hold place for 3 minutes (alarm releases expired holds)
    H-->>A: ok true, spoken slot label
    A->>C: reads the window back digit-safe, asks for an explicit yes
    C->>A: "Yes"
    A->>H: tools/call confirm_reschedule(MP1003, slot id)
    H->>S: slot hold becomes a booking (idempotent), Parcel moves, old slot freed
    H-->>A: ok true, booked window label
    A->>C: confirms the new window, asks if anything else is needed
    C->>A: "That's all, thank you"
    A->>A: goodbye speak node, then default edge to the shared hangup tool
    A-->>C: call ends (time_limit_secs 900, every open step hands over to the care assistant at 600)
```

The expression edges (`verified == "yes"`, `verified == "locked"`,
`reschedule_enabled == "no"`, duration ≥ 600) run without a model call on voice.
Chat conversations have no stored variables, so `verify`'s LLM edges route those
cases instead; their conditions are pinned to the exact fragment of the latest
`verify_caller` result, because the model once took a locked edge after a result
that was not a lock (see [debugging-story.md](debugging-story.md)).

Each hop in the sequence — the webhook and every tool call — leaves a span in
the shared `CallSession` actor (one span per hop, with its dependency timings;
the ticket's `CaseWriter` adds one `storage` span per put attempt). The
`parcel-trace` function renders them: `/trace/<conversation id>` is an HTML
timeline that auto-refreshes every 3 s, so a live call can be watched building
up; `/trace/<uuid>.json` is the same spans as JSON. The spans carry no personal
data by construction (the owner rebuilds each one from a fixed field whitelist,
and a test runs every tool with the seed data to assert it).

## Why each kind of storage — and why separate functions

Four places things could live; each does exactly one job here.

- **Stateful Actors** hold every value that must be correct under concurrency.
  A read-modify-write (failure counts, slot capacity, holds) is serialised per
  actor instance, so two callers can never both take the last place, and the
  timers (alarms) run in the same serialised loop — the `DeliverySlot` expiry,
  the `CaseWriter` retries, the watchdog's 20 s tick. Warm round trip 11-12 ms;
  a cold placement is ~685 ms, which is why the webhook warms the session actor
  with a read-only `trace()` call sent in parallel with its lookups, before it
  records any span.
- **KV** holds the one value that is read on every request, written rarely, and
  tolerates a stale read: the feature flags (`flags/v1`). KV reads here measure
  644 ms to about 1.2 s and KV has no transactions, so anything that needs
  serialisation or a transaction does not belong there.
- **Object storage** holds the case files: written once per ticket, read by
  people (`GET /cases/<ticket_id>`), kept after the call state is gone, never
  queried or updated in place. Not the actor (it must outlive the conversation)
  and not KV (blob-shaped, write-once, no in-place edits). The put is slow
  (measured 1.9-3.4 s), which is exactly why it belongs to the `CaseWriter`
  actor that owns nothing else.
- **Separate functions** are for code, not state. The watchdog must fail, deploy
  and be paged independently of the hotline it watches. The trace reference must
  not be able to write: its stub type exposes only `trace()`, and it keeps its
  own release cadence, logs and failure domain. Sharing the actor type
  (`CALL_TRACE` → `CallSession`) gives both one durable state with no copy to
  keep in step — the reasoning in more detail in
  [`trace/README.md`](../trace/README.md#why-sharing-beats-the-alternatives).

## Workflow diagrams

The conversation flow exactly as built by `buildNodes()` / `buildEdges()` in
`assistant/workflow.ts`: main 11 nodes / 39 edges, start at `notice`.
Edge kinds: `expr` = deterministic comparison checked by the platform,
`llm` = natural-language condition judged by the model, `default` =
unconditional. The hand-over edges (bold below) target the care assistant —
the conversation itself moves, keeping its id.

```mermaid
flowchart TD
  notice["notice (speak)<br>opening notice"]
  intent["intent (prompt)<br>greet, find intent"]
  faq["faq (prompt)<br>hours, windows, rules"]
  verify["verify (prompt)<br>first parcel: collect, verify_caller"]
  verifyother["verify_other (prompt)<br>any later parcel: never inherits verification"]
  service["service (prompt)<br>get_parcel_status"]
  reschedule["reschedule (prompt)<br>list, hold, confirm"]
  reschedoff["resched_off (speak)"]
  locked["locked (speak)"]
  goodbye["goodbye (speak)"]
  hangup["hangup (tool)"]
  care(["care assistant merlion-parcel-care"])

  notice -->|"default"| intent
  intent -->|"expr: verified == yes"| service
  intent -->|"expr: verified == locked"| locked
  intent -->|"expr: duration >= 600 s"| care
  intent -->|"llm: general question"| faq
  intent -->|"llm: wants a parcel"| verify
  intent -->|"llm: asks for a human"| care
  intent -->|"llm: done"| goodbye
  faq -->|"expr: duration >= 600 s"| care
  faq -->|"llm: asks about a parcel"| verifyother
  faq -->|"llm: asks for a human"| care
  faq -->|"llm: done"| goodbye
  verify -->|"expr: verified == yes"| service
  verify -->|"expr: verified == locked"| locked
  verify -->|"expr: duration >= 600 s"| care
  verify -->|"llm: latest result says verified yes"| service
  verify -->|"llm: latest result says verified locked"| locked
  verify -->|"llm: asks for a human"| care
  verify -->|"llm: done"| goodbye
  verifyother -->|"expr: duration >= 600 s"| care
  verifyother -->|"llm: latest result says verified yes"| service
  verifyother -->|"llm: latest result says verified locked"| locked
  verifyother -->|"llm: asks for a human"| care
  verifyother -->|"llm: done"| goodbye
  service -->|"expr: duration >= 600 s"| care
  service -->|"llm: wants to reschedule"| reschedule
  service -->|"llm: general question"| faq
  service -->|"llm: another parcel"| verifyother
  service -->|"llm: asks for a human"| care
  service -->|"llm: done"| goodbye
  reschedule -->|"expr: reschedule_enabled == no"| reschedoff
  reschedule -->|"expr: duration >= 600 s"| care
  reschedule -->|"llm: another parcel"| verifyother
  reschedule -->|"llm: back to status / booking done"| service
  reschedule -->|"llm: asks for a human"| care
  reschedule -->|"llm: done"| goodbye
  reschedoff -->|"default"| care
  locked -->|"default"| care
  goodbye -->|"default"| hangup
```

And the care assistant's own flow once the hand-over lands:

```mermaid
flowchart TD
  ccare["c_care (prompt)<br>do not greet again; one-line problem; create_escalation_ticket"] -->|"llm: caller is done"| cgoodbye["c_goodbye (speak)"]
  cgoodbye -->|"default"| changup["c_hangup (tool, terminal)"]
```

Why the hand-over goes to a second assistant, in short (full reasoning in
[`assistant/README.md`](../assistant/README.md)): MCP tools attach per
assistant and cannot be scoped per node, so the ticket tool lives with a
specialist. The care assistant runs a slower model (a complaint needs a good
summary more than speed) and its own voice, so the caller hears the care
desk pick up; the conversation id survives the move, so the backend's
CallSession — keyed by conversation id — carries the caller's verification
across.

Why the graph is safe, in three points (full reasoning in
[`assistant/README.md`](../assistant/README.md)):

1. **Expression edges are only trusted where they cannot lie.** The
   `verified == "yes"` / `verified == "locked"` expression edges exist only
   on `verify` and (spec 23) `intent`, and a conversation occupies one of
   those two nodes only while `verified` is still `"no"`: the webhook starts
   every conversation there, only `verify_caller` can change the variable,
   and no edge returns to `intent` once the call has left it — so a stale
   `"yes"` cannot short-circuit its way to `service`. The intent edges exist
   because MCP tools are available in every node: a call can call
   `verify_caller` before the graph has left intent, and Telnyx evaluates
   expression edges right after a tool result, before the next model reply.
2. **`verify_other` exists because `verified` is per conversation, not per
   parcel.** After any completed parcel journey, every path back into
   verification (`faq`, `service` re-asking) lands in `verify_other`, which has
   LLM edges only and instructions that an earlier verification never carries
   over. The server stays safe either way; this keeps the conversation from
   looping too.
3. **The base instructions never tell the model to avoid tools**, because on
   calls every LLM edge *is* offered to the model as a tool — forbidding tools
   would silently stop routing.
4. **The main assistant has no ticket tool to misuse** (spec 27): its
   `allowed_tools` leave out `create_escalation_ticket`, so its instructions
   can only promise to pass the caller on — the care assistant creates the
   ticket and holds the no-false-promise rule about the ticket number.
