# Spike Findings

## Spike 02 — Stateful Actor + KV in one project (spike-actor)

Date: 2026-12-26 · Project: `spikes/spike-actor` (umbrella `telnyx.toml`, actor + KV binding)
Live URL: `https://spike-actor-5c882461-f.telnyxcompute.com` (func id `5c882461-f855-4f15-b35c-4d448098fdb8`)

**Q1 — does an actor serialise concurrent read-modify-write calls? Yes, exactly as documented.**
**Q2 — does a KV `env` binding work inside a `telnyx.toml` (actor) project? Yes.** No fallback to
the KV REST API was needed.

### What was built and shipped

```
telnyx-edge new-func --actor --name spike-actor        # in spikes/, scaffolded telnyx.toml + src/
telnyx-edge storage kv create --name spike-kv          # KV ID 878f13da-37cb-4142-9167-671a7abd8034, status provision_ok immediately
# telnyx.toml additions: [[actors]] binding=COUNTER type=Counter; [storage.kv.CACHE] id=<kv id>
telnyx-edge types                                      # generated telnyx-env.d.ts: env.COUNTER -> ActorNamespace<Counter>, env.CACHE -> KvNamespace
npx tsc --noEmit                                       # strict typecheck passes
telnyx-edge ship                                       # deployed in 1m15s
```

`Counter` actor (spikes/spike-actor/src/counter.ts) keeps `count` in `this.ctx.storage`:
`increment()` = read + 1 + write back, returns `{count}`; `get()` returns `{count}`.
Routes (src/index.ts): `GET /health` → 200; `POST /count/:name` → `env.COUNTER.idFromName(name).increment()`;
`GET /count/:name` → `.get()`; `PUT /kv/:key` (raw body = value, optional `?ttl=` seconds) → `env.CACHE.put(key, value, {expirationTtl})`;
`GET /kv/:key` → `env.CACHE.get(key)`, 404 when missing. Keys validated against `^[a-zA-Z0-9-_/=.]+$`.

### Q1: 50 concurrent read-modify-writes → exactly 50

```
seq 50 | xargs -P 50 -I{} curl -sS -o /dev/null -X POST -w '%{http_code}\n' \
  https://spike-actor-5c882461-f.telnyxcompute.com/count/race-test | sort | uniq -c
#   50 200
curl -sS $B/count/race-test
# {"name":"race-test","count":50}          <- exactly 50, no lost update

# repeat on a fresh actor name (race-test-2): 50/50 HTTP 200, final {"name":"race-test-2","count":50}
```

Stronger evidence from the function's own logs (`telnyx-edge logs spike-actor --type invocations`):
all 50 `POST /count/race-test` handlers report 200 with server durations stepping up from
≈1276 ms to ≈1593 ms — consistent with one-instance creation on the first call (~600 ms,
as measured separately on fresh names) plus 50 calls dispatched one at a time, each waiting
for the prior increments to commit. Per-instance isolation also held (`alice` stayed 0 while
`bob` went 0 → 1). A second serialized batch on a fresh name (50 concurrent POSTs, all 200)
ends at exactly 50 as well.

Also: instances persist — re-read minutes after the races, with many intervening calls in
between, `GET /count/race-test` and `/count/race-test-2` both still return `{"count":50}`
and `bob` is still at 1.

### Q2: `[storage.kv.CACHE]` works in `telnyx.toml`

`[storage.kv.CACHE]` with the namespace id in the umbrella `telnyx.toml` resolved inside the
actor project with no deploy error, and `env.CACHE.get/put` work at runtime:

```
curl -sS -X PUT "$B/kv/hello"      --data-binary 'spike-value-123'
# {"ok":true,"key":"hello","size_bytes":15}
curl -sS "$B/kv/hello"
# spike-value-123                          (byte-for-byte round-trip)
curl -sS "$B/kv/missing-key"
# {"error":"not found","key":"missing-key"} with status=404
curl -sS -X PUT "$B/kv/user/123" --data-binary '{"n":123}'   # keys with '/' work
curl -sS "$B/kv/user/123"       # -> {"n":123}
```

TTL: `PUT "$B/kv/short-ttl?ttl=5" --data-binary 'gone-in-5s'` → `{"ok":true,...}`;
**after 10 s it returns 404** (`{"error":"not found","key":"short-ttl"}`) while the non-TTL
`hello` key still returns its value. `expirationTtl` is honored server-side.

Invalid keys (charset outside `[a-zA-Z0-9-_/=.]`, e.g. `bad:key`) are rejected by the function
with 400 before ever reaching KV.

Since the binding works, spec step 6 (KV REST API fallback) was not needed and was not attempted.

### Latency (measured 2026-12-26, ~23:29 local)

Client-side = `curl -w '%{time_total}'` from this machine to the live URL; handler (`duration_ms`)
and per-op (`actor_ms`/`kv_ms`) come from the function's structured logs.

| Operation | Server (handler) | Client (total) |
| - | - | - |
| `GET /health` (baseline) | 0 ms | 208–231 ms |
| Warm actor `increment` (`POST /count/latency`) | actor_ms 15–19 ms (duration_ms same) | 220–254 ms |
| Warm actor `get` (`GET /count/latency`) | actor_ms 10–12 ms | 221–241 ms |
| First call on a *new* actor name (`/count/fresh-N`) | 596–616 ms (placement) | 826–903 ms |
| Warm `GET /kv/hello` | kv_ms 942–1188 ms | 1.16–1.41 s |
| `PUT /kv/...` | kv_ms 1517–1661 ms | 1.72–1.97 s |
| `GET /kv/missing` (404) | kv_ms 1956 ms | — |

Reading: a warm actor call adds only ~10–20 ms over the function's baseline, but **a KV `get`
costs ~1s and a KV `put` ~1.5–1.6s of handler time** — the KV binding round-trips to the KV
REST API from the function, so it is ~50–100× the cost of an actor storage op. KV is fine for
cache/session data on occasional requests; it is far too slow to touch on every turn of a
latency-sensitive voice request. Actor storage is the fast path for hot per-entity state.

### Commands run (summary)

1. `telnyx-edge new-func --actor --name spike-actor` (spikes/) → id `5c882461-f855-4f15-b35c-4d448098fdb8`
2. `telnyx-edge storage kv create --name spike-kv` → id `878f13da-37cb-4142-9167-671a7abd8034`, `provision_ok`
3. `telnyx-edge types` → `telnyx-env.d.ts` with `COUNTER` + `CACHE`; `npx tsc --noEmit` clean
4. `telnyx-edge ship` → live at `https://spike-actor-5c882461-f.telnyxcompute.com`
5. `curl $B/health` → 200; `curl -X POST $B/count/bob` → `{"name":"bob","count":1}`
6. `seq 50 | xargs -P 50 -I{} curl -X POST $B/count/race-test` ×2 (fresh names) → count exactly 50 both times
7. `curl -X PUT $B/kv/hello --data-binary 'spike-value-123'` / `curl $B/kv/hello` → value round-trips
8. `curl -X PUT "$B/kv/short-ttl?ttl=5" --data-binary 'gone-in-5s'`; `sleep 10; curl $B/kv/short-ttl` → 404
9. `telnyx-edge logs spike-actor --type runtime/--type invocations` → structured JSON logs confirm `actor_ms`, `kv_ms`, serialization ramp
