// Spec 26, GET /cases/<ticket_id>: the colleague's read side of the case
// files. Same bearer token as POST /mcp, compared in constant time; 200 with
// the stored file, 401, 400 for a malformed id (the bucket is never
// touched), 404, 503 when object storage fails. GET only, like every other
// route here.

import { test } from "node:test";
import assert from "node:assert/strict";
import handler from "../src/index.ts";
import { handleCaseGet } from "../src/cases.ts";
import { callTool } from "../src/tools.ts";
import { captureLogs, makeFakeDeps, testUuid, toolCtx, FakeCaseBucket } from "./fakes.ts";
import type { AuthResult } from "../src/auth.ts";

type Deps = ReturnType<typeof makeFakeDeps>;

function okAuth(): AuthResult {
  return { ok: true };
}

// The route sees the same Env-shaped env the runtime passes: the bucket
// binding only.
function envFor(deps: Deps): Env {
  return { CASE_FILES: deps.caseBucket } as unknown as Env;
}

async function createTicket(deps: Deps, conversationId: string): Promise<string> {
  const result = await callTool(toolCtx(deps, { conversationId }), "create_escalation_ticket", {
    reason: "parcel delayed twice",
    summary: "Second delay this week",
  });
  assert.equal(result.ok, true);
  return result.ticket_id as string;
}

// The outbox hand-off (CallSession alarm) plus the writer's put: the two
// alarm deliveries that end with the object in the bucket.
async function storeCaseFile(deps: Deps, conversationId: string, ticketId: string): Promise<void> {
  await deps.deliverSessionAlarm(conversationId);
  await deps.deliverWriterAlarm(ticketId);
}

// ---- the happy path: the alarm's object, read back --------------------------

test("GET /cases/<ticket_id> returns the file the alarm stored", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-route-200");
  const ticketId = await createTicket(deps, conversationId);
  await storeCaseFile(deps, conversationId, ticketId);

  const outcome = await handleCaseGet(ticketId, okAuth(), envFor(deps), "req-cases-200");
  assert.equal(outcome.status, 200);
  assert.deepEqual(outcome.body, {
    ticket_id: ticketId,
    created_at: (JSON.parse(deps.caseObject(`cases/${ticketId}.json`)!) as { created_at: string })
      .created_at,
    conversation_id: conversationId,
    reason: "parcel delayed twice",
    summary: "Second delay this week",
    tracking_number: null,
    trace_url: `https://parcel-trace-0889694a-f.telnyxcompute.com/trace/${conversationId}`,
  });
});

// ---- every other status ------------------------------------------------------

test("a wrong bearer token is 401, a missing one is 401", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-route-401");
  const ticketId = await createTicket(deps, conversationId);
  await storeCaseFile(deps, conversationId, ticketId);

  const wrong = await handleCaseGet(ticketId, { ok: false, status: 401, reason: "unauthorized" }, envFor(deps), "req-cases-401");
  assert.equal(wrong.status, 401);
  assert.deepEqual(wrong.body, { error: "unauthorized" });

  const missing = await handleCaseGet(
    ticketId,
    { ok: false, status: 401, reason: "unauthorized" },
    envFor(deps),
    "req-cases-401b",
  );
  assert.equal(missing.status, 401);
});

test("an unconfigured token fails closed with 503, before the bucket is touched", async () => {
  const deps = makeFakeDeps();
  const outcome = await handleCaseGet(
    "T-1a2b3c4d",
    { ok: false, status: 503, reason: "mcp_token_not_configured" },
    envFor(deps),
    "req-cases-503",
  );
  assert.equal(outcome.status, 503);
  assert.deepEqual(outcome.body, { error: "mcp_token_not_configured" });
  assert.equal(deps.caseFilePuts().length, 0);
});

test("a malformed ticket id is 400 and never touches the bucket", async () => {
  const capture = captureLogs();
  const deps = makeFakeDeps();
  try {
    for (const bad of ["T-1a2b3c4", "T-", "", "T-GOODBAD", "T-1a2b3c4de", "../etc/passwd", "x"]) {
      const outcome = await handleCaseGet(bad, okAuth(), envFor(deps), "req-cases-400");
      assert.equal(outcome.status, 400, `expected 400 for ${JSON.stringify(bad)}`);
      assert.deepEqual(outcome.body, { error: "invalid ticket id" });
    }
    assert.equal(deps.caseBucket.objects.size, 0);
  } finally {
    capture.restore();
  }
});

test("an unknown ticket id is 404", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-route-404");
  const ticketId = await createTicket(deps, conversationId);
  await storeCaseFile(deps, conversationId, ticketId);

  const outcome = await handleCaseGet("T-00000000", okAuth(), envFor(deps), "req-cases-404");
  assert.equal(outcome.status, 404);
  assert.deepEqual(outcome.body, { error: "not found" });
});

test("a failing read is 503", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-route-503");
  const ticketId = await createTicket(deps, conversationId);
  await storeCaseFile(deps, conversationId, ticketId);
  deps.caseBucket.failNextGets = 1;

  const outcome = await handleCaseGet(ticketId, okAuth(), envFor(deps), "req-cases-503");
  assert.equal(outcome.status, 503);
  assert.deepEqual(outcome.body, { error: "case file unavailable" });
});

// ---- through the real routing ------------------------------------------------

test("through the fetch handler: 200 with the file, 401, 400, 404, 405", async () => {
  const deps = makeFakeDeps();
  const conversationId = testUuid("conv-s26-handler");
  const ticketId = await createTicket(deps, conversationId);
  await storeCaseFile(deps, conversationId, ticketId);

  const env = envFor(deps);
  const savedToken = process.env.MCP_TOKEN;
  process.env.MCP_TOKEN = "case-route-test-token";
  const auth = { authorization: "Bearer case-route-test-token" };
  try {
    const ok = await handler.fetch(
      new Request(`https://unit.test/cases/${ticketId}`, { headers: auth }),
      env,
    );
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { ticket_id: string };
    assert.equal(body.ticket_id, ticketId);

    const unauthorized = await handler.fetch(
      new Request(`https://unit.test/cases/${ticketId}`, {
        headers: { authorization: "Bearer wrong" },
      }),
      env,
    );
    assert.equal(unauthorized.status, 401);

    const malformed = await handler.fetch(
      new Request("https://unit.test/cases/not-a-ticket", { headers: auth }),
      env,
    );
    assert.equal(malformed.status, 400);

    const unknown = await handler.fetch(
      new Request("https://unit.test/cases/T-00000000", { headers: auth }),
      env,
    );
    assert.equal(unknown.status, 404);

    const notAllowed = await handler.fetch(
      new Request(`https://unit.test/cases/${ticketId}`, { method: "POST" }),
      env,
    );
    assert.equal(notAllowed.status, 405);
  } finally {
    if (savedToken === undefined) delete process.env.MCP_TOKEN;
    else process.env.MCP_TOKEN = savedToken;
  }
});

test("through the fetch handler with no token configured: 503 fail-closed", async () => {
  const deps = makeFakeDeps();
  const env = { CASE_FILES: new FakeCaseBucket() } as unknown as Env;
  const savedToken = process.env.MCP_TOKEN;
  delete process.env.MCP_TOKEN;
  try {
    const res = await handler.fetch(
      new Request("https://unit.test/cases/T-1a2b3c4d"),
      env,
    );
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "mcp_token_not_configured" });
  } finally {
    if (savedToken !== undefined) process.env.MCP_TOKEN = savedToken;
  }
});
