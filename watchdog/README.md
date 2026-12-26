# parcel-watchdog

A separate Telnyx Edge project that watches the parcel hotline from the outside and tells us
within about a minute when it is broken. It shares **no deployment** with what it watches: it
only ever talks to the hotline's public URLs — the same paths a caller's assistant would use.

- One StatefulActor, `Watch`, single instance named `global` (`env.WATCH.idFromName("global")`).
- Every 20 s an alarm fires and runs four checks in parallel, 8 s budget each.
- `GET /start` arms the alarm if it is not already armed; it is safe to repeat.
- `GET /status.json` — one JSON object: overall state, per-check state, last latency, time of the
  last tick, `stale:true` when the last tick is over 60 s ago, and the incident list.
  **200 when up and fresh, 503 when down or stale** — any outside uptime service can watch the
  watchdog with a plain HTTP check.
- `GET /` — small self-contained HTML status page (inline CSS, no external assets, phone-sized,
  refreshes every 10 s, every value HTML-escaped).

Not yet shipped: the function record exists (id in `telnyx.toml`, assigned by
`telnyx-edge new-func --actor`), but it has never been deployed from this repo. Deploy later with
`npm install && telnyx-edge ship` from this directory.

## The four checks and where to look first when one fails

| check | request it makes | healthy is | what it catches | look first at |
| --- | --- | --- | --- | --- |
| `deep` | `GET /health/deep` | 200 with `ok:true` (KV + actor + MCP tools/list) | the backend is gone, its bindings are broken, KV or the actor namespace is failing, the tool layer is erroring | `telnyx-edge logs parcel-hotline`, `telnyx-edge inspect parcel-hotline` (BINDINGS table), then `curl` the deep-health URL and read which sub-check is `ok:false` |
| `auth` | `POST /mcp` **with no token** | **401** | the auth layer is off: **200 = the door is open** (anyone can call the tools, worst case), **503 = `MCP_TOKEN` secret missing** (fail-closed but unusable) | secrets: is `MCP_TOKEN` still set (`telnyx-edge secrets`), backend `src/auth.ts` / `src/mcp.ts` deploy, `mcp_request` log lines with reason `mcp_token_not_configured` |
| `webhook` | unsigned `POST /webhook/variables` | **401** (not 503) | the webhook signature check is off or unconfigured: **200 = unsigned webhooks accepted** (spoofable calls), **503 = `TELNYX_PUBLIC_KEY` missing** | `TELNYX_PUBLIC_KEY` secret, backend `src/webhook.ts`, the platform's Ed25519 webhook settings |
| `errors` | `GET /metrics.json` | no name with ≥ 3 errors and ≥ 20% errors over the 5-minute window | a storm of failures on one surface (tool exceptions, 5xx, degraded webhooks) even when the endpoints still answer fast | the breached `kind:name` in the reason (`error_rate:mcp:<tool>` etc.), then that surface's log lines in `telnyx-edge logs parcel-hotline`; spec 16's `Metrics` actor |

Notes on `errors`: `404` from `/metrics.json` counts as **not available, not a failure** — the
endpoint ships separately and the hotline is not judged broken for it. The parser looks for a
5-minute per-name window (`last_5_minutes`, `5m`, `windows: {"5": ...}` … keys containing a
standalone "5" / "five" / "300"), and each name's `count`/`errors`. If the document has no
recognisable 5-minute window the check fails loudly with `no_5m_window` rather than guessing.

## Detection time and its arithmetic

- Ticks fire every **20 s**. A failure that starts just after a tick's requests went out is first
  seen by the **next** tick, up to 20 s later. A hanging endpoint takes up to its **8 s budget**
  to be classified failed, so the first failure is recorded at most ~28 s after the break starts.
- A check is `down` after **2 failures in a row** — the confirming failure lands on the next tick,
  20 s later: **20 + 8 + 20 ≈ 48 s worst case** for a hanging target (a target that answers fast
  with the wrong status is caught at ~40 s; if both responses hang the full 8 s the absolute
  worst is 56 s).
- Recovery is symmetric: **2 passes in a row**, so a repair is confirmed at most ~40–48 s after it
  is real.
- Staleness: if the last tick is more than **60 s** old the watchdog itself reports stale
  (it stopped ticking): before the first tick ever runs, status.json is also 503.
- One blip never counts: the streak resets on the opposite result, which is why random one-off
  hiccups do not page anyone, and also why a flapping service (fail, pass, fail, pass…) stays
  `up`.

## What this watchdog cannot see

- **The model behaving badly.** All four checks can pass while the assistant gives wrong answers,
  rambles, records to the wrong slot, or misparses spoken tracking numbers. Its tools answer
  correctly in shape only; conversation quality is invisible here.
- **Phone routing.** Telnyx voice/SIP trunk problems, call-control failures, unreachable numbers,
  bad ASR/TTS, dropped calls: a call can fail for every caller while every check is green. Watch
  call setup success and call control logs separately.
- Anything between the cracks of the cadence: slow-but-under-8-s degradation, single failed
  requests (by design, one blip is ignored), incidents shorter than ~20 s, and anything the
  hotline does not expose on its public URLs. The watchdog also cannot watch itself; that is what
  `stale:` on `status.json` is for (an outside uptime service is expected to watch the watcher).

## Operating it

- Environment variables (org-scoped, injected as `process.env`): `TARGET` — base URL of the
  hotline (default `https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com`);
  `ALERT_URL` — optional webhook. When unset, state changes log `alert` at level error with
  `alert_sent:false`, and the incident records `alert_sent:false`. When set, every state change
  (down and recovery) POSTs one JSON document (`watchdog`, `event:"state_change"`, `check`,
  `change`, `reason`, `at`) with a 5 s timeout and exactly one retry — always **after** the next
  alarm has been armed, so alerting can never delay or block re-arming.
- The alarm re-arms itself first thing on every fire, inside a `try/finally` discipline: a tick
  whose fetches, alert POSTs, bookkeeping or storage writes throw is logged (`tick_error` /
  `outcome:"error"`) and the next alarm is still set 20 s out.
- Memory: the last **200 ticks** and **50 incidents** (an incident is a down-period: check,
  started, ended (`null` while ongoing), reason, and whether the open/recovery alert was
  delivered). Older incidents are dropped closed-first so an open one is never silently forgotten.
- Logs: one JSON object per line — `request` (HTTP), `start`, `tick`, `alert` (level error, one
  per state change), `rearm_error`, `status` — each with `ts`, `level`, `event`, `request_id`
  (null actor-side), `duration_ms` where it applies.

## Layout

| file | purpose |
| --- | --- |
| `telnyx.toml` | umbrella manifest (StatefulActor project): `WATCH` binding -> `Watch`, function identity |
| `src/index.ts` | fetch handler: `GET /start`, `GET /status.json`, `GET /`, 405/404 elsewhere |
| `src/actors/watch.ts` | the `Watch` stateful actor: arm, tick + re-arm, alert, status |
| `src/checks.ts` | the four check evaluators + parallel runner with an injected clock/fetch |
| `src/state.ts` | tick -> state reducer, incidents, caps, status payload, HTTP mapping |
| `src/alerts.ts` | POST to `ALERT_URL`: 5 s timeout, one retry, never throws |
| `src/page.ts` | the HTML status page, escaped at every interpolation |
| `src/log.ts`, `src/util.ts` | JSON logging, timeout race |

## Tests and typecheck

```
npm install
npm test        # node --test tests/*.test.ts
npm run typecheck
```

54 tests run against in-memory fakes that host the **real** `Watch` actor
(`new Watch(ctx, env)` with a fake storage that also stands in for the alarm slot) plus an
injected clock and fetch: detection after two failures, one blip ignored, recovery after two
passes, re-arm after a throwing tick, `/start` twice arms once, open door (200 on `POST /mcp`) is
down, stale status is 503, HTML escaping, metrics-window parsing (5-minute window isolated from
the 60-minute one, 404 = not available), alert retry/one-retry semantics, alert-after-re-arm
ordering, tick/incident caps, and the 200/503 status mapping.
