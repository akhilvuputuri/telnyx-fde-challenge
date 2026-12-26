# Spec 13: fixes to assistant/ from review

Observed on the live API (facts, not guesses):
- List endpoints return `{data:[...], meta}`. Single-object GETs return the object **unwrapped**, for example
  `GET /ai/mcp_servers/{id}` -> `{"id": "...", "name": ...}`. `integration_secrets` lists fine.
- LLM edges are exposed to the model as tool calls, so a conversation's tool calls include transitions that are
  not MCP tools.

Fix in `deploy.ts`:
1. `dataOf` returns `{}` for an unwrapped body, so ids become the string "undefined". Accept both shapes, and
   exit with an error if a returned id is missing or empty, before anything uses it.
2. `listAll` returns the rows so far when a page fails. A failed list then looks like "nothing exists" and the
   deploy creates a duplicate. Any non-200 or malformed page must abort the deploy.
3. If two resources share the exact name, abort and print their ids instead of picking the first.
4. Accept any 2xx as success on writes.
5. Make the functions importable without running `main()` (run only when executed directly) and add
   `assistant/tests/deploy.test.ts` using `node:test` and a stubbed `fetch`: unwrapped id, wrapped id, missing
   id, failed list creates nothing, duplicate names abort, second deploy updates rather than creates.

Fix in `chat-test.ts`:
6. Scenario 5 must fail only on MCP tools (`ALL_TOOLS`), not on workflow transitions.
7. Pair a tool result with its call by `tool_call_id` when the message has one. Pairing by order breaks when
   transitions are recorded as calls. Fall back to `looksLike`, never to order.
8. Every scenario must also fail if any turn got an empty assistant reply. Otherwise scenarios 4, 5 and 8 pass
   when the assistant is simply broken.

Done when: tests, validate, dry run and typecheck pass. Update the README if behaviour it describes changed.
