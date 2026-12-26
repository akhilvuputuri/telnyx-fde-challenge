# Spec 17: watchdog/, tells us within a minute that the hotline is broken

A separate Telnyx Edge project, so it does not share a deployment with what it watches. Follow the layout of
`backend/` (telnyx.toml, fetch-style handler, StatefulActor, npm scripts, tsconfig, JSON logs). Leave ids that
only the platform can assign the way a not-yet-shipped project should have them; `telnyx-edge new-func --help` and
`backend/FINDINGS.md` show how. Work only in `watchdog/`; do not ship, do not edit `backend/`.

- Actor `Watch` (one instance, `global`) re-arms an alarm every 20 s. `GET /start` arms it if it is not running
  and is safe to repeat. An alarm that throws must still re-arm.
- Each tick runs in parallel, 8 s timeout each, against `TARGET` (default
  `https://parcel-hotline-a8fbb8bc-9.telnyxcompute.com`):
  - `deep`: `GET /health/deep` is 200 with `ok:true`.
  - `auth`: `POST /mcp` with no token is **401**. 200 means the door is open; 503 means the secret is missing.
  - `webhook`: unsigned `POST /webhook/variables` is **401**, not 503.
  - `errors`: `GET /metrics.json`; fail if any name has at least 3 errors and at least 20% errors over 5
    minutes. 404 counts as "not available", not a failure, because the endpoint ships separately.
- A check is `down` after 2 failures in a row (so at most about 48 s to detect) and `up` after 2 passes. Record each
  change as an incident: check, started, ended, reason. Keep the last 200 ticks and 50 incidents.
- On a change, POST JSON to `ALERT_URL` if that env var is set (5 s timeout, one retry, never blocks re-arming).
  Always log `alert` at level error. Without `ALERT_URL`, record `alert_sent:false`.
- `GET /status.json`: overall state, each check's state, last latency, time of the last tick, `stale:true` if the
  last tick is over 60 s ago, and incidents. HTTP 200 when up, 503 when down or stale, so any outside uptime
  service can watch the watchdog.
- `GET /`: a small self-contained HTML status page, refreshed every 10 s, readable on a phone, no external
  assets. All values HTML-escaped.
- README: what each check catches, detection time and its arithmetic, what it **cannot** see (the model
  behaving badly, phone routing), and where to look first for each failing check.

Tests with fakes and an injected clock: detection after two failures, one blip ignored, recovery, re-arm after a
throw, `/start` twice arms once, open door (200 on `/mcp`) is down, stale status is 503, escaping. Done when
tests and tsc pass.
