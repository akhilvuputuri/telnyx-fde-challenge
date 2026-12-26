// Deploy tests against a stubbed Telnyx API (spec 13). The fake speaks both
// response shapes observed on the live API: list endpoints return
// {data: [...], meta}; single-object writes may be bare or wrapped in a
// `data` envelope.
//
// Run: node --experimental-strip-types --test assistant/tests/

import test from "node:test";
import assert from "node:assert/strict";

import { DeployError, runDeploy, type DeployIds, type FetchLike, type Row } from "../deploy.ts";
import { ASSISTANT_NAME } from "../config.ts";

const API = "https://api.telnyx.com/v2";

interface FakeOptions {
  failListPath?: string; // GET on this path returns 500
  assistantCreateWithoutId?: boolean; // POST ai/assistants returns 200 without an id
  preseedAssistants?: Row[];
}

function makeApi(opts: FakeOptions = {}) {
  const state = {
    secrets: [] as Row[],
    mcp: [] as Row[],
    tools: [] as Row[],
    assistants: [...(opts.preseedAssistants ?? [])] as Row[],
  };
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  let seq = 0;
  const nextId = (prefix: string): string => `${prefix}-${++seq}`;
  const byId = (rows: Row[], id: string): Row | undefined =>
    rows.find((r) => r["id"] === id);

  const fetchImpl: FetchLike = async (url, init) => {
    const method = init.method;
    const pathWithQuery = url.slice(API.length + 1);
    const [path, queryText = ""] = pathWithQuery.split("?");
    const pathOnly = path as string;
    const pageNumber = Number(new URLSearchParams(queryText).get("page[number]") ?? "1");
    const body: Row =
      init.body !== undefined ? (JSON.parse(init.body) as Row) : ({} as Row);
    calls.push({ method, path: pathOnly, body });

    const json = (status: number, payload: unknown) => ({
      status,
      text: async () => JSON.stringify(payload),
    });

    if (method === "GET") {
      const listed =
        pathOnly === "integration_secrets"
          ? state.secrets
          : pathOnly === "ai/mcp_servers"
            ? state.mcp
            : pathOnly === "ai/tools"
              ? state.tools
              : pathOnly === "ai/assistants"
                ? state.assistants
                : null;
      if (listed === null) return json(404, { errors: [] });
      if (opts.failListPath === pathOnly) {
        return json(500, { errors: [{ code: "500", title: "stubbed failure" }] });
      }
      return json(200, {
        data: pageNumber > 1 ? [] : listed,
        meta: { total_pages: 1, page_number: 1, page_size: 100, total: listed.length },
      });
    }

    if (pathOnly === "integration_secrets") {
      const row: Row = {
        id: nextId("secret"),
        identifier: body["identifier"],
        record_type: "integration-secret",
      };
      state.secrets.push(row);
      return json(201, row); // bare single object
    }
    if (pathOnly === "ai/mcp_servers") {
      const row: Row = {
        id: nextId("mcp"),
        name: body["name"],
        type: body["type"],
        url: body["url"],
      };
      state.mcp.push(row);
      return json(200, { data: row }); // wrapped
    }
    if (pathOnly.startsWith("ai/mcp_servers/")) {
      const row = byId(state.mcp, pathOnly.slice("ai/mcp_servers/".length));
      if (row === undefined) return json(404, { errors: [] });
      for (const key of ["name", "type", "url", "api_key_ref"]) {
        if (body[key] !== undefined) row[key] = body[key];
      }
      return json(200, { data: row });
    }
    if (pathOnly === "ai/tools") {
      const row: Row = {
        id: nextId("tool"),
        display_name: body["display_name"],
        type: body["type"],
      };
      state.tools.push(row);
      return json(200, row); // bare single object
    }
    if (pathOnly.startsWith("ai/tools/")) {
      const row = byId(state.tools, pathOnly.slice("ai/tools/".length));
      if (row === undefined) return json(404, { errors: [] });
      if (body["display_name"] !== undefined) row["display_name"] = body["display_name"];
      return json(200, row);
    }
    if (pathOnly === "ai/assistants") {
      if (opts.assistantCreateWithoutId) return json(200, { data: { name: body["name"] } });
      const row: Row = { id: nextId("assistant"), name: body["name"] };
      state.assistants.push(row);
      return json(200, { data: row }); // wrapped
    }
    if (pathOnly.startsWith("ai/assistants/")) {
      const row = byId(state.assistants, decodeURIComponent(pathOnly.slice("ai/assistants/".length)));
      if (row === undefined) return json(404, { errors: [] });
      for (const key of ["name", "model", "instructions"]) {
        if (body[key] !== undefined) row[key] = body[key];
      }
      return json(200, { data: row });
    }
    return json(404, { errors: [] });
  };

  return {
    fetchImpl,
    calls,
    writeCalls: () => calls.filter((c) => c.method !== "GET"),
    state,
  };
}

function deploy(fetchImpl: FetchLike): Promise<DeployIds> {
  return runDeploy({ fetchImpl, apiKey: "test-key", mcpToken: "test-token", log: () => {} });
}

test("unwrapped create ids are read (secret, shared tool)", async () => {
  const api = makeApi();
  const ids = await deploy(api.fetchImpl);
  assert.equal(ids.secretId, api.state.secrets[0]!["id"]);
  assert.equal(ids.hangupToolId, api.state.tools[0]!["id"]);
  assert.match(ids.hangupToolId, /^tool-/);
  assert.equal(ids.actions.secret, "created");
  assert.equal(ids.actions.hangupTool, "created");
});

test("wrapped create ids are read (mcp server, assistant)", async () => {
  const api = makeApi();
  const ids = await deploy(api.fetchImpl);
  assert.equal(ids.mcpServerId, api.state.mcp[0]!["id"]);
  assert.equal(ids.assistantId, api.state.assistants[0]!["id"]);
  assert.equal(ids.actions.mcpServer, "created");
  assert.equal(ids.actions.assistant, "created");
});

test("a write response without an id aborts before anything uses it", async () => {
  const api = makeApi({ assistantCreateWithoutId: true });
  await assert.rejects(deploy(api.fetchImpl), (err: unknown) => {
    assert.ok(err instanceof DeployError);
    assert.equal(err.event, "assistant_no_id");
    assert.equal(err.fields["status"], 200);
    return true;
  });
  // Nothing ran after the failed create: no id was ever "undefined".
  const last = api.calls[api.calls.length - 1]!;
  assert.equal(last.method + " " + last.path, "POST ai/assistants");
  assert.equal(api.state.assistants.length, 0);
});

test("a failed list aborts the deploy and creates nothing", async () => {
  const api = makeApi({ failListPath: "integration_secrets" });
  await assert.rejects(deploy(api.fetchImpl), (err: unknown) => {
    assert.ok(err instanceof DeployError);
    assert.equal(err.event, "list_failed");
    assert.equal(err.fields["status"], 500);
    return true;
  });
  assert.equal(api.writeCalls().length, 0);
  assert.deepEqual(
    [api.state.secrets.length, api.state.mcp.length, api.state.tools.length, api.state.assistants.length],
    [0, 0, 0, 0],
  );
});

test("two resources with the exact name abort with every id printed", async () => {
  const api = makeApi({
    preseedAssistants: [
      { id: "assistant-a", name: ASSISTANT_NAME },
      { id: "assistant-b", name: ASSISTANT_NAME },
    ],
  });
  let caught: DeployError | null = null;
  try {
    await deploy(api.fetchImpl);
  } catch (err) {
    if (err instanceof DeployError) caught = err;
    else throw err;
  }
  assert.ok(caught !== null);
  assert.equal(caught.event, "resource_ambiguous");
  assert.deepEqual((caught.fields["ids"] as string[]).sort(), ["assistant-a", "assistant-b"]);
  // No assistant write happened: the deploy refused to update an arbitrary one.
  assert.ok(!api.calls.some((c) => c.method !== "GET" && c.path === "ai/assistants"));
  assert.ok(!api.calls.some((c) => c.method !== "GET" && c.path.startsWith("ai/assistants/")));
});

test("the second deploy updates in place instead of creating duplicates", async () => {
  const api = makeApi();
  const first = await deploy(api.fetchImpl);
  const sizes = [
    api.state.secrets.length,
    api.state.mcp.length,
    api.state.tools.length,
    api.state.assistants.length,
  ];
  const second = await deploy(api.fetchImpl);

  assert.equal(second.secretId, first.secretId);
  assert.equal(second.mcpServerId, first.mcpServerId);
  assert.equal(second.hangupToolId, first.hangupToolId);
  assert.equal(second.assistantId, first.assistantId);
  assert.deepEqual(
    [
      api.state.secrets.length,
      api.state.mcp.length,
      api.state.tools.length,
      api.state.assistants.length,
    ],
    sizes,
  );
  assert.deepEqual(sizes, [1, 1, 1, 1]);

  assert.equal(second.actions.secret, "reused");
  assert.equal(second.actions.mcpServer, "updated");
  assert.equal(second.actions.hangupTool, "updated");
  assert.equal(second.actions.assistant, "updated");

  const created = (method: string, path: string): number =>
    api.calls.filter((c) => c.method === method && c.path === path).length;
  assert.equal(created("PUT", `ai/mcp_servers/${first.mcpServerId}`), 1);
  assert.equal(created("PATCH", `ai/tools/${first.hangupToolId}`), 1);
  assert.equal(created("POST", "ai/assistants"), 1); // the first run only
  assert.equal(created("POST", `ai/assistants/${first.assistantId}`), 1);
  // No duplicate creates:
  assert.equal(created("POST", "ai/mcp_servers"), 1);
  assert.equal(created("POST", "ai/tools"), 1);
  assert.equal(created("POST", "integration_secrets"), 1);
});
