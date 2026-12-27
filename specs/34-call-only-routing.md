# Spec 34: put the call-only routing instruction where only calls see it (assistant/ only)

Wording B of spec 33 went live and chat got worse: 15/16, then 13/16. In chat the main assistant was told to call a transition tool that does not
exist there, so it called a tool named "None", or `confirm_reschedule` with an empty slot id. Once the hand-over was late and no ticket was made. The care
desk also asked for a tracking number before making the ticket once. (The fourth failure, scenario 3, was a garbled postcode in a tool call.)

Cause: one instruction, read on both channels, about something that exists on one. On calls each LLM edge is offered to the model as a tool whose
description is the edge prompt; on chat the assistant never sees edge prompts (a separate call judges them). So the call-only half belongs there.

Replays to GLM-5.3-Flash with the real tool definitions and histories that include tool calls, 30 each for first ask, asking again, person first:

| Design | Calls: handed over | Chat: one sentence, no tool |
|---|---|---|
| Spec 29 wording | 60/90 | 90/90 |
| Wording B (live) | 89/90 | 88/90, but live chat failed as above |
| No tool mentioned in the rule | 71/90 | 90/90 |
| Same, plus the sentence in the care edges' prompt | 88/90 | 90/90 |

The replays of spec 33 used plain-text histories and understated the problem. Replays are not calls.

1. `MAIN_PROMISE_RULE` ends at "with no question, no offer and no other option." Remove everything after it. `n_reschedule` agrees: no mention of a
   transition tool, a routing option, or reaching the care desk through other tools.
2. The care desk LLM edges (the shared `isHuman` prompt) end with: "Select this in the same reply that tells the caller they are being passed to the
   care desk: saying it without selecting this leaves the caller stranded."
3. `c_care`: replace the tracking number sentence with "A ticket needs only a reason and a one-line problem, nothing else." The tool has no tracking
   number field.
4. Unit tests: rule and `n_reschedule` name no tool or routing option; every main-to-care LLM edge carries the sentence. Remove tests that pin wording B.
5. `assistant/README.md` spec 33 section and the `config.ts` comment: shorten to what was tried, what happened, and the design above with this table.
   Say plainly that wording B was live and was worse on chat.
One to three commits. Tests, validate and type check pass. Do not deploy.
