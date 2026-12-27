# Spec 22: do not hang up on an unanswered question (assistant/ only)

Live, 2 of 12 scenarios: the assistant said "Is there anything else I can help with?" and, with no caller message in
between, "Thank you for calling Merlion Parcel. Goodbye." On chat, Telnyx judges LLM edges in a separate call after each
reply, so "has nothing further" was judged true once the task was done.
1. `workflow.ts`: `isDone`, and the escalate->goodbye edge (reuse the same constant), become explicit: take this only
   when the caller's own most recent message says goodbye, declines more help, or says they are finished. A
   completed booking or ticket is not enough. Never when the assistant has just asked something the caller has not
   answered.
2. `chat-test.ts`: every scenario fails if the goodbye speak text follows an assistant message containing "?" with no
   caller message between. Export it as a pure function with unit tests (bad case, normal goodbye, no goodbye).
3. Scenario 11 `clean-goodbye`: ask the opening hours, then "No, that's all, thank you. Bye." The goodbye speak text
   must appear.
4. README: update both tables and one line on the cause.
Done when tests, validate and typecheck pass. Do not deploy.
