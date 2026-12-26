# Spike 02: Stateful Actor and KV in one project

Goal: answer two open questions before the real build.
Q1. Does an actor serialise concurrent read-modify-write calls as documented?
Q2. Does a KV `env` binding work inside a `telnyx.toml` (actor) project?

1. In `spikes/`, run `telnyx-edge new-func --actor --name spike-actor`.
2. Actor class `Counter` with `increment(): Promise<{count:number}>` that reads
   `count` from `this.ctx.storage`, adds 1, writes it back, and `get()`.
3. Create a KV namespace: `telnyx-edge storage kv create --name spike-kv`
   (wait until it is ready), and bind it as `CACHE` in `telnyx.toml` using
   `[storage.kv.CACHE]` with its id.
4. Routes in `fetch`:
   - `POST /count/:name` -> `env.COUNTER.idFromName(name).increment()`
   - `GET  /count/:name` -> `get()`
   - `PUT  /kv/:key` (body = value, optional `?ttl=`), `GET /kv/:key`
   - `GET /health` -> 200
5. Ship. Then:
   - Fire 50 concurrent `POST /count/race-test` (e.g. `xargs -P 50` with curl) and
     check the final count is exactly 50.
   - Put and get a KV key; put one with `ttl=5` and read it after 10 s.
6. If the KV binding does not work in `telnyx.toml`, record the exact error, then
   try the KV REST API (`https://api.telnyx.com/v2/storage/kvs/...`) from the function
   and record whether that works.

Done when `spikes/FINDINGS-02.md` has a "Spike 02" section answering Q1 and Q2 with the
commands run and their real output, plus latency of an actor call and a KV get.
