# parcel-trace — one call's whole path, read through a shared actor

A Telnyx Edge Compute function that reads the recorded trace of one phone
call: the greeting webhook, each MCP tool call, and (from spec 26) the
storage hops. Open `/trace/<conversation id>` on a phone during a live demo
and watch the call build up; the page auto-refreshes every 3 s.

This function is a **reference**: it ships **no actor class**. The actor
type it reads is owned by another function on the same account.

## What is shared

The `CallSession` **actor type**. One actor instance per conversation id
holds two things under separate storage keys:

| Storage key | Written by | Read by |
|---|---|---|
| `state` — verified parcel, verified-at, ticket id | backend (`parcel-hotline`), during tools/call | backend, during tools/call |
| `trace` — the call's spans, newest 200 kept | backend: one span per tools/call, one per webhook | this function (`trace()`), read-only |

The owner **ships the class**: `backend/src/actors/callSession.ts`, exported
from the `parcel-hotline` function. This function declares the same `type`
under its own `binding` — `[[actors]] binding = "CALL_TRACE", type =
"CallSession"` in `telnyx.toml` — and the runtime routes the binding to the
owner's actor and its state. No second instance is created; a write through
the backend's binding is visible to a read through this binding
immediately, because there is only one durable state.

The read surface is narrowed in code: `src/trace.ts` types the stub with
**only `trace()`**. There is no `recordSpan` on this function's stub type
and no actor class in its bundle — the reference cannot write even by
accident.

## Routes

| Route | What it does |
|---|---|
| `GET /trace/<uuid>.json` | The conversation's spans as JSON: `{"trace_id": ..., "spans": [...]}`. Unknown conversation: 404. Not a UUID: 400, and the shared actor is never touched. `Cache-Control: no-store`. |
| `GET /trace/<uuid>` | The same spans as an HTML timeline: hops in order, start offset relative to the first hop, duration, dependencies with their own timings, failures marked (`FAIL`), everything HTML-escaped. Readable on a phone; auto-refreshes every 3 s. Unknown: 404 (the page still refreshes, so it can be opened before the call starts). Not a UUID: 400. |
| `GET /health/liveness` | 200, touches nothing. |
| `GET /health/readiness` | 200 when the `CALL_TRACE` binding is configured, else 503. |
| `GET /` | What this is. |
| anything else | 404. |

Logs are one JSON object per line (`ts`, `level`, `event`, `request_id`,
`duration_ms` where it applies), like every other project here.

## A span

One span per hop, as stored by the owner's `CallSession.recordSpan`:

```json
{
  "at": 1797033600000,
  "hop": "mcp",
  "name": "get_parcel_status",
  "request_id": "5f4c…",
  "outcome": "refused",
  "reason": "not_verified",
  "duration_ms": 12,
  "deps": [{ "dep": "Parcel.getView", "ms": 5, "outcome": "ok" }],
  "deps_dropped": 0
}
```

`outcome` is always the kind — `ok`, `refused` (a business answer, shown
neutral with its code), or `error`/`degraded` (marked FAIL) — and `reason`
carries the code (e.g. `not_verified`, `flags_timeout`); it is null for ok
results. `hop` is `webhook` (the dynamic-variables webhook), `mcp` (one
tools/call) or `storage` (a storage hop, written from spec 26).
`deps_dropped` is set by the actor when it had to truncate the deps list
beyond 40. `trace_id` is the conversation id everywhere; the actor is
named by the conversation id, so opening one call's trace means opening
one actor.

**No personal data, by construction.** The owner rebuilds every span from a
fixed whitelist of fields before it is stored: only `at`, `hop`, `name`,
`request_id`, `outcome`, `reason`, `duration_ms` and the `deps` list exist.
There is no field a name, postcode, phone number, tool argument, `say`
text or tracking number could land in, and the backend's test runs every
tool with the seed data and asserts none of it appears in the spans.

Recording is best-effort on the write side too: the tools path waits at
most 250 ms for the write, then drops it and logs `trace_dropped`; the
webhook sends one read-only `trace()` RPC to the shared actor as its
lookups begin — in parallel with them — which is what warms the actor
(whose cold start used to land inside the first verify of a live call),
and writes its span with one `recordSpan` RPC the moment its answer is
built; neither call is waited for past that point. A dropped span never
changes or fails a response, and never counts as degraded.

## Why sharing beats the alternatives

**Beats a second store** (a KV namespace or a second actor owned by this
function): the trace would be a *copy* that has to be kept in step. The
backend would write two places for every hop, twice the quota and twice the
latency, and the copy could lag or drift — a 404 on a conversation that is
mid-call, or spans missing from a live demo. With a shared actor there is
one durable state; the newest-200 cap lives in exactly one place; and
`trace()` reads what was actually recorded, the moment it was recorded.

**Beats a call to the backend** (this function calling `parcel-hotline`'s
HTTP endpoints to read the trace): it would need a new public endpoint and
its own auth, one more service to be down, one more network hop on the read
path, and one function's release cadence would drag the other's — the
reference could not be shipped, restarted or rolled back independently of
the hotline it watches. Sharing the actor needs none of that: the binding
is account-local, the read is a single actor RPC, and the two functions
keep separate deploy cadences, separate logs and separate failure domains
by construction.

The trade-off, and why it is fine: the reference reads through the owner's
actor, so a change to the span shape is a change to the owner's class —
which is exactly where the span shape should live. And `trace()` is the
only method the reference can call, so the read cannot write, hold locks,
or disturb the conversation's verification state.

## Test

```bash
npm install
npm test         # node --test tests/*.test.ts (14 tests, <1 s)
npm run typecheck
```

The binding is faked in tests with a stub that exposes only `trace()`,
exactly like the real reference surface.

## Release status

Live at <https://parcel-trace-0889694a-f.telnyxcompute.com> (checked 27
December 2026: `/health/liveness` answers 200, the index page renders, a
non-UUID path answers 400 and an unknown conversation 404). Registered with
`telnyx-edge new-func --actor` (func_id
`0889694a-fd4e-4f2f-a327-195943673538`, in `telnyx.toml`); shipped after the
backend (the owner) had shipped the actor class it reads.
