# Spec 28: corrections to spec 25 from review

Fix each with a test that fails first. Do not rewrite the earlier commits; add new ones that say what was wrong.
1. **The webhook does not warm the actor, though the code comment, commit and READMEs say it does.** `openSpanWrite` only makes a
   local promise; the first RPC to `CallSession` leaves in `settle`, after the lookups. Send a real, read-only RPC to the
   actor (for example `trace()`) at the start, in parallel with the lookups, then `recordSpan` when the answer is ready.
   Neither is waited for past the answer, neither can degrade it, and a rejection is always handled. Test the order of the
   calls with a fake: the first session RPC happens before the flags lookup resolves. Simplify `openSpanWrite` if it is no longer needed.
2. **Recording can fail a tool result.** `ctx.deps.session(...)` or `recordSpan(...)` throwing synchronously escapes
   `recordSpanCapped`. Same check for the webhook. Nothing from recording may escape.
3. `npx tsc --noEmit` fails in `backend/` (`tests/spec25-trace.test.ts:447`). Run the type check in both projects before every commit.
4. **A refusal is not a failure.** The page shows red "FAIL" for `postcode mismatch`, `not_verified`, `slot_full` and so on. Keep
   three kinds: ok, refused (a business answer, neutral colour, code shown), failed (`exception`, `internal_error`,
   `flags_unavailable`, `degraded`, a dependency error or timeout). Record the kind in the span: `outcome` is
   `ok|refused|error|degraded` using the existing `classifyToolResult`, and `reason` is the code. Now `reason` is always null for tools.
5. At most 8 dependencies are kept, silently. `list_delivery_slots` alone can make more. Raise it to 40 and add `deps_dropped` when it is exceeded.
6. `trace/`: the index page prints `<conversation id>` unescaped, so browsers swallow it; the header comment in `src/index.ts` says both
   functions write, but this one only reads.
Correct the README sentences on warming to say what the code does; the reviewer adds the live timing. Do not ship.
