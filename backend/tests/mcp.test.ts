import { test } from "node:test";
import assert from "node:assert/strict";
import { handleMcpPost } from "../src/mcp.ts";
import { makeFakeDeps, testUuid } from "./fakes.ts";
import { captureLogs } from "./fakes.ts";

const NOW = Date.UTC(2026, 11, 26, 2, 0);

function mcpRequest(body: unknown): Request {
  return new Request("https://parcel-hotline.example/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
}

const INIT_BODY = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "node-test", version: "0.0.1" },
  },
};

interface JsonRpcEnvelope {
  jsonrpc?: string;
  id?: number;
  result?: {
    protocolVersion?: string;
    serverInfo?: { name?: string };
    tools?: { name: string }[];
    content?: { type: string; text: string }[];
  };
  error?: { message?: string };
}

test("mcp: initialize answers JSON with the server info, no session id", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const res = await handleMcpPost(
    mcpRequest(INIT_BODY),
    deps,
    { ok: true },
    "req-mcp-init",
  );
  assert.equal(res.status, 200);
  assert.ok((res.headers.get("content-type") ?? "").includes("application/json"));
  assert.equal(res.headers.get("mcp-session-id"), null); // stateless
  const payload = (await res.json()) as JsonRpcEnvelope;
  assert.equal(payload.result?.serverInfo?.name, "parcel-hotline");
  capture.restore();
});

test("mcp: tools/list returns the six hotline tools", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const res = await handleMcpPost(
    mcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    deps,
    { ok: true },
    "req-mcp-list",
  );
  assert.equal(res.status, 200);
  const payload = (await res.json()) as JsonRpcEnvelope;
  const names = payload.result?.tools?.map((t) => t.name);
  assert.deepEqual(names, [
    "verify_caller",
    "get_parcel_status",
    "list_delivery_slots",
    "hold_slot",
    "confirm_reschedule",
    "create_escalation_ticket",
  ]);
  capture.restore();
});

test("mcp: tools/call returns one JSON text block with a say sentence", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const res = await handleMcpPost(
    mcpRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "verify_caller",
        arguments: { tracking_number: "m p 1 0 0 1", postcode: "52 01 23" },
        _meta: { telnyx_conversation_id: testUuid("conv-mcp") },
      },
    }),
    deps,
    { ok: true },
    "req-mcp-call",
  );
  assert.equal(res.status, 200);
  const payload = (await res.json()) as JsonRpcEnvelope;
  const block = payload.result?.content?.[0];
  assert.ok(block !== undefined);
  assert.equal(block.type, "text");
  const parsed = JSON.parse(block.text) as {
    ok: boolean;
    say: string;
    verified?: string;
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verified, "yes");
  assert.equal(typeof parsed.say, "string");

  // The conversation id flows through to the tool_call log line, and both
  // identity fields are logged, null when absent.
  const line = capture.lines.find((l) => l["event"] === "tool_call");
  assert.equal(line!["conversation_id"], testUuid("conv-mcp"));
  assert.equal(line!["call_control_id"], null);
  assert.equal(line!["tool"], "verify_caller");
  assert.equal(line!["outcome"], "ok");
  capture.restore();
});

test("mcp: an expected failure is a normal tool result, not a protocol error", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const res = await handleMcpPost(
    mcpRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "get_parcel_status",
        arguments: { tracking_number: "MP1002" },
        _meta: { telnyx_conversation_id: testUuid("conv-mcp-unverified") },
      },
    }),
    deps,
    { ok: true },
    "req-mcp-gate",
  );
  assert.equal(res.status, 200);
  const payload = (await res.json()) as JsonRpcEnvelope;
  assert.equal(payload.error, undefined); // not a JSON-RPC error
  const parsed = JSON.parse(payload.result!.content![0]!.text) as {
    ok: boolean;
    reason: string;
    say: string;
  };
  assert.equal(parsed.ok, false);
  assert.equal(parsed.reason, "not_verified");
  assert.equal(typeof parsed.say, "string");
  capture.restore();
});

test("mcp: bearer rejection answered before the transport sees the request", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps({ now: () => NOW });
  const unauthorized = await handleMcpPost(
    mcpRequest(INIT_BODY),
    deps,
    { ok: false, reason: "unauthorized" },
    "req-mcp-401",
  );
  assert.equal(unauthorized.status, 401);

  const unconfigured = await handleMcpPost(
    mcpRequest(INIT_BODY),
    deps,
    { ok: false, reason: "mcp_token_not_configured" },
    "req-mcp-503",
  );
  assert.equal(unconfigured.status, 503);
  capture.restore();
});

test("mcp: a body that is not JSON answers 400", async () => {
  const capture = captureLogs();
  const req = new Request("https://parcel-hotline.example/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "this is not json",
  });
  const res = await handleMcpPost(req, makeFakeDeps(), { ok: true }, "req-mcp-400");
  assert.equal(res.status, 400);
  capture.restore();
});
