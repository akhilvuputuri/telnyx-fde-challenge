# Spike 01: ship a hello function

Date: 2026-12-26. Function: ``spikes/spike-hello``, func_id `c056a7ca-1a78-4abc-8368-c9fdcf776f0d`,
scaffolded with `telnyx-edge new-func -l ts -n spike-hello` (exit 0).

## What was run

1. `telnyx-edge new-func -l ts -n spike-hello` in `spikes/` -> OK.
2. Rewrote `spikes/spike-hello/index.ts` so that:
   - `GET /health` and `/health/*` -> 200, empty body
   - `GET /` -> 200 `{"ok":true,"request_id":"<uuid>"}`
   - one JSON log line per request on stdout: `ts`, `level`, `event`, `request_id`, plus
     `method`, `path`, `status`, `duration_ms`, `uptime_ms`.
3. `telnyx-edge ship` (in `spikes/spike-hello`) -> exit 0.
4. `curl` the live URL: `GET /` x3, then `GET /health`, `GET /health/deep`, then two more
   probes while checking log behaviour.
5. `telnyx-edge logs spike-hello --since 10m --json` (several runs), `telnyx-edge metrics spike-hello`,
   `telnyx-edge ship status spike-hello` ("The function's latest build succeeded.").

## Live URL

https://spike-hello-c056a7ca-1.telnyxcompute.com

URL format: `https://<func_name>-<func_id prefix>.telnyxcompute.com`, where the prefix is the
first 10 characters of the func_id (`c056a7ca-1` from `c056a7ca-1a78-4abc-8368-c9fdcf776f0d`).

## Ship duration

- CLI's own report: "Func 'spike-hello' is now deployed! (shipped in 2m35s)"
- Wall clock around the whole command (measured): 170 s, exit 0.
- From ship's output, it validates the skeleton, collects 5 files (8237-byte archive), runs
  `npm ci` + `npm run build` (tsc) remotely, resolves dependencies, uploads, then monitors the
  rollout. No local toolchain is needed to ship: the first local `npm run build` failed with
  `tsc: command not found` until `npm install`, and shipping still worked regardless (local-only issue).

## Cold vs warm response times

All five timed requests were served by one warm container: the `uptime_ms` I log on every
request puts them at 28.6 s / 28.9 s / 29.1 s (the three `GET /`) and 32.3-32.5 s (the health
probes) after the same container start (~15:23:53Z), so no request paid a container cold start.

| request | status | end-to-end (curl `time_total`) | server-side (`duration_ms`) |
|---|---|---|---|
| GET / #1 | 200 | 0.556 s (fresh DNS+TCP+TLS) | 3 ms |
| GET / #2 | 200 | 0.210 s | 1 ms |
| GET / #3 | 200 | 0.212 s | 0 ms |
| GET /health | 200 | 0.215 s | 1 ms |
| GET /health/deep | 200 | 0.202 s | 1 ms |

- **Cold start after idle was NOT measured.** The idle / scale-to-zero test was skipped this
  session, so there is no number for the first request after the platform reclaims an idle
  container. Warm requests cost ~0.2 s end-to-end, ~3 ms inside the function (metrics p50 = 3 ms).
- Container boot cost, observed from rollout boots (not paid by any of my requests): bundle
  download 0.8-2.2 s (`[bundle-launcher] event=downloaded seconds=0.80/1.21/1.42/2.19 attempts=1`)
  plus `npm start` to listening ~0.3 s, i.e. roughly 1-3 s per container from start to serving.
  That is the likely cold-start penalty, but a real measurement is still missing.

## Do JSON log lines come back intact from `logs --json`?

Yes. `--json` returns `{"meta":{"has_more":false,"partial":false},"data":[...]}` where each
record is `{record_type, timestamp, level, message}` and `message` is my original single-line
JSON string, byte for byte, embedded as a string (i.e. double-encoded). Verbatim record:

```json
{
  "record_type": "compute_func_runtime_log",
  "timestamp": "2026-12-26T15:24:21.81Z",
  "level": "info",
  "message": "{\"ts\":\"2026-12-26T15:24:21.757Z\",\"level\":\"info\",\"event\":\"request\",\"request_id\":\"10526335-3896-4cb0-b4fb-e67b01ab39b9\",\"method\":\"GET\",\"path\":\"/\",\"status\":200,\"duration_ms\":3,\"uptime_ms\":28613}"
}
```

- The three `request_id`s in the log lines match the three `request_id`s returned in the HTTP
  responses, so requests are traceable end to end through the logs.
- The `level` I set in my JSON is mirrored by the record (`"level": "info"`); platform noise
  lines (npm banner, `[bundle-launcher]`) come back as `"level": "unknown"`.
- `PORT` inside the container is `18080`, not 8080.

## Log delay

- Ingest is fast: across six JSON lines, the record's platform `timestamp` minus my own `ts`
  inside the message was 53-134 ms.
- Visibility in `logs` is not: two queries run right after requests (one after an explicit
  `sleep 8`, one after `sleep 12` after another pair of requests) returned **none** of the
  just-made request lines and none of the boot lines from the ~15 s before. Both reported
  `has_more: false, partial: false`, so `has_more: false` does not mean everything ingested so
  far is included. The missing lines were all present in a query made about a minute later.
- Practical rule for this stack: a request's log line is missing for at least ~15 s after the
  request and was reliably present after roughly 30-60 s; do not query sooner and do not trust
  `has_more` for freshness.

## `telnyx-edge metrics spike-hello` (verbatim)

```
Function: spike-hello (c056a7ca-1a78-4abc-8368-c9fdcf776f0d)
Period:  last 24h

Requests
  Total:         3
  Success (2xx): 3  (100.0%)
  Client error:  —  (0.0%)
  Errored:       —  (0.0%)

Latency (p50 / p95 / p99)
  3ms / 5ms / 5ms

Duration
  Avg:  2ms

CPU
  Avg used:  1.6m
  Max used:  1.6m
  Limit:     —

Memory
  Avg used:  759.4 MiB
  Max used:  759.4 MiB
  Limit:     3840.0 MiB
```

At that point I had made 7 requests myself (3 `GET /`, 3 `/health*`, 1 more `GET /` and `/health`
during the log-delay probes) and the platform had made at least 1 `GET /` (below). Metrics
counted only 3. Either `/health` requests are excluded and/or the metrics window lags more
than log queryability; not determined from this data.

## Other observations

- The rollout booted 7 containers in ~8 s (seven `server_start` lines, payload `bytes=7676`
  each), which matches the platform placing the revision across regions; my requests then all
  landed on one of them.
- One `GET /` appears in the logs that matches no curl from this session
  (`request_id da3df87c-63ab-4aeb-87de-d70f5c7edf8d`, ts 15:24:16.278Z, `duration_ms` 6, served
  by the container started ~15:23:55Z). Presumably platform-generated rollout traffic; my
  function logged it like any other request.
- The platform's own periodic health probes do not show up in runtime logs: the only
  `/health...` request lines observed are the ones I curl'd.

## Anything that failed

- Nothing in the deploy path failed: first `ship` succeeded, `ship status` clean, and every
  request returned 200.
- Gaps, not failures: cold start after idle was not measured (see above), and metrics lag or
  undercount (see above).
- The CLI prints an update notice on every command (0.8.0 installed, 0.8.1 available) — cosmetic only.
