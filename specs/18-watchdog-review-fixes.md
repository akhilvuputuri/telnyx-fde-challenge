# Spec 18: watchdog/ fixes from review

`/metrics.json` is now fixed: `{"last_5_minutes": {"<name>": {count, errors, refused, p50, p95}}, "last_60_minutes": {...}}`.
1. Read `last_5_minutes` exactly; delete the key-guessing helpers. An **empty** object means no traffic and is a
   pass. Today it fails with `no_5m_window`, so a quiet hotline looks down. A missing key is still a failure.
2. The watchdog's own unsigned probes land in `webhook:variables` and `mcp:unauthorized` as `refused`, about 15
   each per 5 minutes, and dilute the error rate: 3 real errors in 18 requests is under 20%. Use
   errors / (count - refused). Zero or negative denominator with errors >= 3 is a breach.
3. `start()` trusts the stored `armed` flag. If the alarm was lost, nothing can restart it. Treat it as running
   only when `getAlarm()` returns a time no more than 60 s in the past; otherwise arm again and log `rearmed_lost_alarm`.
Tests for each, including 3 errors + 15 refused = down. Update the README. Work only in `watchdog/`; do not ship.
