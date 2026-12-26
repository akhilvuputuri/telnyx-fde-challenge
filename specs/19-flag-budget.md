# Spec 19: the flag time limit is below KV's real latency (backend/ only)

Measured on calls 65 s apart (cache cold, as with real single callers): KV reads took 644, 685 and two hit our
700 ms limit (705, 711). So about half of ordinary calls ran `degraded` on default flags, and three such calls in five
minutes would raise a false alarm. The limit is the cause, not KV: earlier reads measured about 1 s.
1. `FLAGS_BUDGET_MS` 700 -> 2000; `WEBHOOK_BUDGET_MS` 1200 -> 2400. The assistant's webhook timeout is 3000 ms, so
   the answer still arrives inside it. Correct every comment that explains the old numbers.
2. Keep the wait from being repeated: when the cached value is older than 60 s but younger than 10 min, answer with
   it immediately and refresh in the background (`source:"cache"`, `degraded:null`, new field `stale_ms`). Only a
   cache that is empty or older than 10 min waits for KV. The tool path (`getRequired`) is unchanged: a switched-off
   feature must take effect within 60 s there, because the tools are what enforce it.
3. Tests for both; FINDINGS section "Flag time limit" with the measurements above.
Done when tests and tsc pass. Do not ship.
