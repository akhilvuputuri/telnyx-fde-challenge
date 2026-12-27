# Spec 29: hand over on the turn the caller asks (assistant/ only)

Live run after spec 27, 27 December 2026: 14 of 15 passed. Scenario 10 failed with `assistants per turn: main, main, main, care`.
Caller: "Actually, please raise a ticket for me instead". Main: "I'll pass you to the care desk ... Would you still like to choose one of
the delivery windows?" It announced a hand-over and then asked its own question. On chat an LLM edge is judged after the reply, so the
question kept the conversation on the main assistant, and the caller had to ask twice.
1. Main promise rule: when the caller asks for a ticket, complaint, human or callback, reply with one short sentence that
   says they are being passed to the care desk, and nothing else: no question, no offer, no other option, in every step.
   `n_reschedule` must not contradict it.
2. The `isHuman` edge condition: judged on the caller's own most recent message, whatever the assistant replied. Asking for a
   ticket instead of a booking counts.
3. Chat tests: scenarios 6 and 10 also assert the conversation is on care right after the turn that asked (turn 1 and turn 3),
   and that the main assistant's reply on that turn has no question mark. Unit tests for the new checks and the wording.
4. One paragraph in assistant/README.md with the evidence above.
Two or three commits. Tests, validate and type check pass. Do not deploy.
