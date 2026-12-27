# Spec 38: every talking step can end the call, and the spec-37 retest

## Why

Spec 37 fixed a step that lacked a route (`n_reschedule` had no edge to `n_verify_other`).
Reading the graph for the same kind of gap found one more: `n_verify` and `n_verify_other`
have no edge to `n_goodbye`. Their only exits are verified, locked, the care desk and the
600-second timeout. A caller who fails verification and says "never mind, goodbye" hears a
goodbye from the model, but the call cannot reach `n_goodbye` and `n_hangup`, so it does not
end by itself. No scenario covers this path: scenarios 3 and 4 stop before the goodbye.

This was found by reading `buildEdges()`, not by a failing call. Say so in the documents.

## What to change

### A. The edges (`assistant/workflow.ts`)

Add `e_verify_goodbye` (`n_verify -> n_goodbye`) and `e_verify_other_goodbye`
(`n_verify_other -> n_goodbye`), both LLM edges using `IS_DONE_PROMPT`, each declared last
among its step's LLM edges (the same position the goodbye edge has in the other steps).

The main graph becomes 11 nodes / 39 edges.

### B. A rule so the next step cannot be added without its exits (`assistant/validate.ts`)

For the main graph, every prompt node must have:

- an LLM edge to the care assistant (already implied by `validateEdgeOrder`; keep that rule),
- an LLM edge to `n_goodbye`,
- a way to reach verification of a parcel: an edge to `n_verify` or `n_verify_other`, unless
  the node is `n_verify` or `n_verify_other` itself.

`n_service`, `n_faq`, `n_reschedule` and `n_intent` must pass as they are after spec 37.
A violation names the node and the missing exit.

### C. Tests

- `assistant/tests/spec38.test.ts`: the two edges exist with `IS_DONE_PROMPT`; the graph is
  11 nodes / 39 edges; `validate` passes; removing any one of the required exits from a copy
  of the edges makes `validate` fail with a message naming the node (one case per rule).
- Update any test that asserts 37 edges.
- `assistant/chat-test.ts`: scenario 16, "wrong postcode, then goodbye": ask about
  `MP1006` with postcode 111111, hear the refusal, then "Never mind, that's all. Goodbye."
  Assert: `verify_caller` returned `verified: "no"`; no parcel tool returned `ok` data for
  `MP1006`; and the conversation ended the way scenario 11 (clean-goodbye) checks its ending.
  Reuse that scenario's ending check: do not write a second one. The suite becomes
  16 scenarios / 18 runs. Do not run the live suite.

### D. Documents

- "37 edges" becomes "39 edges" everywhere, including the workflow diagram in
  `docs/architecture.md` (add the two edges). Check also for any "36 edges" left over.
- The chat suite counts: 16 scenarios / 18 runs. Unit test counts in the README and demo
  script where they are stated (run the suites and use the real numbers).
- `docs/debugging-story.md`, the entry "The second parcel that borrowed a postcode": replace
  the line about the pending retest with these measured results (27 December 2026):
  - live chat, two rounds with specs 36 and 37 live: 17 of 17, then 16 of 17; scenario 15
    passed in both; the one failure was scenario 14 (an early goodbye over an unanswered
    question: the known LLM-edge judging limit, not this change);
  - one browser voice call replaying the failing call from recorded speech (conversation
    `4233776f-7f85-4123-87c5-d30f1bc8566c`): `flow_transitions` showed
    `n_reschedule -> n_verify_other` by `e_reschedule_verify_other`; the assistant asked
    "Could you give me the six-digit delivery postcode for MP1003?"; `verify_caller` was
    called once for MP1003, with 820145, and returned `verified: "yes"`; the call ended by
    itself through `n_goodbye -> n_hangup`. One call is a check, not a rate.
  Then add two sentences on this spec: the same reading of the graph found the missing
  goodbye exits, and `validate.ts` now refuses a prompt node without its exits.
- `README.md` known limits: nothing new; do not claim the goodbye path was seen failing.

## Not in this spec

Deploying and the live chat round.

## Done when

The assistant tests, `assistant/validate.ts` and the type check pass, and the work is
committed in small commits per `AGENTS.md`.
