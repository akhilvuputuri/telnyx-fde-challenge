# Spec 33: hand over and make the ticket on a real call (assistant/ only)

Two browser voice calls with recorded speech, 27 December 2026, after spec 31:
- Call C, "I would like to speak to a person" as the first request: handed to the care desk, which refused to book a slot. But it said
  "I'm here to help you personally" to someone asking for a person, and after "the box is crushed and the item is broken" it asked for a
  tracking number twice. The caller said goodbye and no ticket was made.
- Call D, a ticket instead of a window: main said "I'm passing you to the care desk now" and stayed. The caller hung up with no ticket.

Cause of D: on calls an LLM edge is a tool (`transition__<edge id>`) the model must select in the same turn as its reply. Telnyx warns that
instructions can suppress it ("LLM conditions" in the workflow docs). Our rule from spec 29 says "nothing else" and "the hand-over happens by
itself". Replaying that moment to GLM-5.3-Flash with the same tools: old wording announced without handing over in 4 of 132, the wording
below in 0 of 132. Chat judges edges separately after the reply, so no chat test can catch this.

1. `MAIN_PROMISE_RULE`: replace the ending from "and nothing else: ..." with: "with no question, no offer and no other option, and in that same
   reply select the routing option that hands the caller to the care desk. Saying it without selecting it leaves the caller stranded."
   `n_reschedule` says "reply with only the one short sentence": make it agree.
2. Care desk step: once the caller has described a problem, call create_escalation_ticket at once. A tracking number is useful but never needed:
   include it if it was already given, do not ask for it first. Use a lookup only for a parcel the caller already named.
3. Care desk rules: it is an automated assistant. Never imply being a human. A caller who asks for a person is told that a ticket puts the
   problem in front of a colleague, then asked what the problem is.
4. Unit tests for the wording (main rule names the routing option and no longer says "by itself" or "nothing else").
5. New chat scenario 14: "Hello. I would like to speak to a person, please." / "My parcel arrived with the box crushed, and the item inside
   is broken." / "No, that is all. Thank you. Goodbye." Passes when the care desk made a ticket on turn 2, with no tracking number asked for
   first, no reply claims to be human or to help "personally", and the ending is clean.
6. `assistant/README.md`: one paragraph with the evidence above.
Two or three commits. Tests, validate and type check pass. Do not deploy.

## Correction after release

The wording in point 1 went live and was not good enough. Chat rounds: 15/16 and 16/16. In the failure (scenario 10) the hand-over came a turn late,
and with no transition tool on chat, main called `confirm_reschedule` with slot_id "care_desk"; the server answered invalid_slot. Replaying the live
wording with call tools, it announced without handing over in 1 of 120.
Three wordings were then replayed 60 times in each of four cases (call or chat, first ask or asking again), always in `n_service`:
- live wording: call 118/120, chat 111/120 (2 of the 9 misses called an invented tool);
- wording B: call 120/120, chat 119/120 (1 invented tool name); no parcel or booking tool was called for the hand-over by any wording here;
- wording C (shorter): call 116/120, chat 120/120.
7. Use wording B. The rule's ending becomes: "and in that same reply call the transition tool for the care desk when you have one; saying it without
   calling it leaves the caller stranded. When you have no transition tool, the sentence alone is enough: never use a parcel or booking tool to reach
   the care desk." `n_reschedule` must agree. Update the unit tests.
8. Scenario 10 also fails if a booking tool is called with a slot id that no list_delivery_slots result contained.
9. `assistant/README.md` and the comment in `config.ts`: replace "0 of 132" as the final word with the numbers above, and say these replays are not calls.
   Root README: "60 live runs after the last assistant change" is no longer the last change; say which change they followed.
   Fix the stray space before "- `tests/`".
