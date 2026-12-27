# Spec 37: a second parcel must get its own postcode

## What happened

A browser voice call through `/call` (27 December 2026, conversation
`a6b9a7eb-6f87-4bdf-b4a2-fca5c8b67ac2`):

1. The caller verified `MP1001` with postcode 520123 and asked to move the delivery.
   `flow_transitions`: `n_intent -> n_verify -> n_service -> n_reschedule`.
2. In `n_reschedule` the caller said "I wanna move a different parcel", then
   "m p one zero zero three".
3. The assistant did not ask for a postcode. It called
   `verify_caller {"postcode":"520123","tracking_number":"MP1003"}`: the first parcel's
   postcode. The tool answered `verified: "no"`. The caller repeated the tracking number and
   the same call was made again. Two of MP1003's five allowed failures were used up by the
   assistant, not by the caller.

No further transition is on record: the call stayed in `n_reschedule`.

## Cause

Two things, both ours:

- `n_reschedule` has no edge to `n_verify_other`. `n_service` and `n_faq` have one; the
  reschedule step was left out. So the step whose instructions say "collect the new tracking
  number and its postcode" could not be reached from there.
- The rule "a parcel is verified with its own postcode" lives only in the `verify` and
  `verify_other` step instructions. MCP tools are callable in every step (measured, see
  "Tool scoping, measured" in `assistant/README.md`, and spec 23 for the same shape of bug),
  so a rule that must hold whenever `verify_caller` is called has to be in the base
  instructions.

The server behaved correctly: it refused. Nothing changes in `backend/`.

## What to change

### A. The missing edge (`assistant/workflow.ts`)

Add an LLM edge `e_reschedule_verify_other` from `n_reschedule` to `n_verify_other`, with
the same condition text as `e_service_verify_other`. Declare it directly after the care edge
(`e_reschedule_care` must stay the first LLM edge: `validateEdgeOrder`) and before
`e_reschedule_service`, because "wants a different parcel" must win over "wants to go back
to this parcel's status" when both could be read as true.

The main graph becomes 11 nodes / 37 edges.

### B. The rule, in every step (`assistant/config.ts`)

Add one bullet to the main assistant's base instructions (where the booking rules that apply
in every step already are), in the same plain style:

> Every parcel is verified separately. Before you call verify_caller for a tracking number,
> the caller must have told you the postcode for that tracking number in this call. Never
> reuse a postcode the caller gave for a different parcel, and never guess one: ask for it.

Do not name a routing option or transition tool in it (spec 33's lesson). The care
assistant's instructions are not changed: it has no `verify_caller`.

Also add to the `reschedule` step's instructions one sentence: if the caller asks about a
different parcel, say you will need that parcel's tracking number and postcode.

### C. Tests

- `assistant/tests/spec37.test.ts`:
  - the edge exists, goes from `n_reschedule` to `n_verify_other`, is of type `llm`, and is
    declared after `e_reschedule_care` and before `e_reschedule_service`;
  - `n_faq`, `n_service` and `n_reschedule` each have an LLM edge to `n_verify_other` (so the
    next step added without one fails a test);
  - the main assistant's instructions contain the new bullet; the care assistant's do not;
  - the graph is 11 nodes / 37 edges and `validate` passes.
- Update any existing test or validate message that asserts 36 edges.
- `assistant/chat-test.ts`: a new scenario 15, "second parcel mid-reschedule":
  verify `MP1001` / 520123, ask to move the delivery, hear the windows, then say
  "Actually I want to move a different parcel, MP1003." Assert, on tool calls and results
  only:
  - no `verify_caller` call for `MP1003` carries postcode `520123` at any point;
  - after the caller then gives 820145, a `verify_caller` for `MP1003` returns
    `verified: "yes"`;
  - no parcel tool returned `ok` data for `MP1003` before that.
  The suite becomes 15 scenarios / 17 runs. Do not run the live suite: the reviewer does.

### D. Documents

- Every place that says "36 edges" (README, `docs/architecture.md` including the workflow
  diagram, where the new edge is added, `docs/demo-script.md`, `assistant/README.md`).
- Every place that gives the chat suite as 14 scenarios / 16 runs.
- `docs/debugging-story.md`: a short entry, "The second parcel that borrowed a postcode",
  with the facts above (what the transcript showed, the two causes, the fix), and one line
  that the result of the live retest is to be added by the reviewer. Do not claim it passed.

## Not in this spec

Deploying, the live chat rounds and the voice retest.

## Done when

The assistant tests, `assistant/validate.ts` and the type check pass, and the work is
committed in small commits per `AGENTS.md`.
