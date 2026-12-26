# Findings 03

## Spike 03: stateless MCP server on an Edge Function

**Goal:** prove a Streamable HTTP MCP server runs on Telnyx Edge within the 30 s request cap.

**Live URL:** `https://spike-mcp-70803a32-3.telnyxcompute.com` (func id `70803a32-335e-408c-bdb6-11dd4cd1bf93`, deployed with `telnyx-edge ship --yes` from `spikes/spike-mcp`).

**What shipped** (`spikes/spike-mcp/index.ts`): modeled on `examples/ts/mcp-server` in
team-telnyx/edge-compute (Express app + `/health` probes + start script), but with one
`echo` tool instead of its Telnyx-API tools, and no auth (no secrets in play).

- `@modelcontextprotocol/sdk` 1.32.3, `express` 4.22.3, TypeScript strict, target ES2022.
- Stateless streamable HTTP: each POST creates a fresh low-level `Server` +
  `StreamableHTTPServerTransport` with `sessionIdGenerator: undefined` and
  `enableJsonResponse: true`, then `transport.handleRequest(req, res, req.body)`.
- `echo` takes a required `text` string and returns
  `{"echo": <text>, "server_time": <ISO timestamp>}` as a text content block.
- `GET /health` and `GET /health/*` return 200; non-POST to the MCP endpoint returns
  405; one JSON log line per MCP request with the JSON-RPC method, tool name, and
  `params._meta.telnyx_conversation_id` when present.

### 1. initialize

```
curl -sS -D - -X POST https://spike-mcp-70803a32-3.telnyxcompute.com/ \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"curl","version":"1.0.0"}}}'
```

Real response headers/body (status 200, `time_total` 0.252 s):

```
HTTP/2 200
content-type: application/json
x-envoy-upstream-service-time: 46

{"result":{"protocolVersion":"2025-03-26","capabilities":{"tools":{}},"serverInfo":{"name":"spike-mcp","version":"1.0.0"}},"jsonrpc":"2.0","id":1}
```

Content type: **JSON** (no SSE stream despite the `Accept` allowing both). No
`Mcp-Session-Id` header in the response — stateless, as intended.

### 2. tools/list

```
curl -sS -D - -X POST https://spike-mcp-70803a32-3.telnyxcompute.com/ \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
```

Real response (status 200, `time_total` 0.249 s, `content-type: application/json`):

```
{"result":{"tools":[{"name":"echo","description":"Echo back the provided text plus the server time.","inputSchema":{"type":"object","properties":{"text":{"type":"string","description":"Text to echo back"}},"required":["text"]}}]},"jsonrpc":"2.0","id":2}
```

### 3. tools/call (echo)

```
curl -sS -D - -X POST https://spike-mcp-70803a32-3.telnyxcompute.com/ \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"text":"hello from the edge"},"_meta":{"telnyx_conversation_id":"conv-abc-123"}}}'
```

Real response (status 200, `time_total` 0.279 s, `content-type: application/json`):

```
{"result":{"content":[{"type":"text","text":"{\"echo\":\"hello from the edge\",\"server_time\":\"2026-12-26T15:30:54.214Z\"}"}]},"jsonrpc":"2.0","id":3}
```

The tool returns the echoed text plus server time.

### Two consecutive calls without a session id

The server never issues a session id, and clients send none. Two back-to-back
`tools/call` POSTs with no `Mcp-Session-Id` header (and no `initialize` before them
on that instance) both returned 200:

- call 1: `{"echo":"hello from the edge",...}`, `time_total` 0.279 s
- call 2 (immediately after): `{"result":{"content":[{"type":"text","text":"{\"echo\":\"second call, no session\",\"server_time\":\"2026-12-26T15:30:54.496Z\"}"}]},"jsonrpc":"2.0","id":4}`,
  `time_total` 0.241 s

**Yes — two consecutive calls work with no session id.** This matches the SDK source:
`validateSession()` returns early when `sessionIdGenerator === undefined`, so stateless
transports skip both session and "server not initialized" checks
(`webStandardStreamableHttp.js:745-748`).

### Latency summary (warm instance)

| Request | curl time_total | server-side duration_ms (from logs) |
|---|---|---|
| initialize | 0.252 s | 26 ms |
| tools/list | 0.249 s | 4 ms |
| tools/call (1st) | 0.279 s | 13 ms |
| tools/call (2nd) | 0.241 s | 4 ms |

All far below the 30 s request cap. The instance was already warm after deploy; first
probes (`GET /health`) were 0.512 s end-to-end. No request was near the cap, and
nothing required a stream to stay open, so the cap is a non-issue for this pattern.

### Logging (spec item 3)

Runtime logs (`telnyx-edge logs spike-mcp`) show one JSON line per MCP request, with
method, tool name and `telnyx_conversation_id`:

```
{"ts":"2026-12-26T15:30:54.219Z","level":"info","event":"mcp_request","request_id":"172c7fc7-1a3c-4f83-9bf5-34c9905b8e62","http_method":"POST","path":"/","status":200,"duration_ms":13,"uptime_ms":30108,"rpc_method":"tools/call","tool":"echo","telnyx_conversation_id":"conv-abc-123","message_index":0}
{"ts":"2026-12-26T15:30:54.497Z","level":"info","event":"mcp_request","request_id":"f3b71b6-c9a1-41e7-a6da-a4c5500917da","http_method":"POST","path":"/","status":200,"duration_ms":4,"uptime_ms":30386,"rpc_method":"tools/call","tool":"echo","message_index":0}
```

`GET /health` and `GET /health/liveness` both returned 200 (checked live).
Non-POST requests to the MCP endpoint get a JSON-RPC 405.

### Notes / things that did not behave as expected

- `telnyx-edge logs` history lags ingestion by a couple of minutes; right after the
  curls only `server_start` lines were visible, the per-request lines appeared ~1 min
  later. Nothing was lost, just delayed.
- Ship collected 5 files, ran `npm ci` + `tsc` remotely, and deployed in 1m15s; no
  build errors.
- `telnyx-edge new-func` scaffolds the function directory in the CWD it is run from,
  not relative to the repo, so the directory had to move under `spikes/` (func id
  survives the move since it lives in `func.toml`).

**Conclusion:** a stateless Streamable HTTP MCP server with JSON responses works on
Telnyx Edge with sub-second latency, no session state, and standard-structured logs.
