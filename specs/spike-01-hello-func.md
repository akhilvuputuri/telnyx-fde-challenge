# Spike 01: ship a hello function

Goal: prove the deploy path and learn the real URL format and log behaviour.

1. In `spikes/`, run `telnyx-edge new-func -l ts -n spike-hello`.
2. Make the server answer:
   - `GET /health` and `/health/*` -> 200
   - `GET /` -> JSON `{ "ok": true, "request_id": "<uuid>" }`
   - one JSON log line per request (see AGENTS.md).
3. `telnyx-edge ship`, then `curl` the live URL three times.
4. Fetch logs with `telnyx-edge logs spike-hello --since 10m --json` and
   `telnyx-edge metrics spike-hello`.

Done when `spikes/FINDINGS-01.md` has a "Spike 01" section with: the live URL, ship
duration, cold vs warm response times, whether the JSON log lines come back intact
from `logs --json` (paste one), log delay in seconds, and anything that failed.
