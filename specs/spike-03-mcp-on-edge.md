# Spike 03: stateless MCP server on an Edge Function

Goal: prove a Streamable HTTP MCP server runs on Telnyx Edge within the 30 s request cap.

Reference: `examples/ts/mcp-server` in https://github.com/team-telnyx/edge-compute
(read it first; reuse its structure, not its Telnyx-API tools).

1. In `spikes/`, create function `spike-mcp` (TypeScript).
2. MCP server using `@modelcontextprotocol/sdk`, Streamable HTTP transport, stateless
   (`sessionIdGenerator: undefined`), JSON responses preferred over SSE streams.
   One tool: `echo` with a `text` string argument, returning the text and server time.
3. `/health` and `/health/*` -> 200. Log one JSON line per MCP request including the
   JSON-RPC method, tool name, and `params._meta.telnyx_conversation_id` if present.
4. Ship. Verify against the live URL with curl:
   `initialize`, `tools/list`, `tools/call` (echo). Send
   `Accept: application/json, text/event-stream`.

Done when `spikes/FINDINGS-03.md` has a "Spike 03" section with the live URL, the three
curl commands and their real responses, response content type (JSON or SSE), latency,
and whether two consecutive calls work without a session id.
