# Spec 27: hand complaints to a second assistant with its own tools (assistant/ and docs/ only)

Stretch goal: multi-assistant routing. It also closes a measured gap: MCP tools cannot be limited per workflow node, but each
assistant has its own `allowed_tools`.
Measured on 27 December 2026 with throwaway assistants: an edge target `{"type":"assistant","assistant_id":...,"voice_mode":"distinct"}`
moves the conversation; the conversation id stays the same; the conversation's `metadata.assistant_id` becomes the specialist.
Over the chat API, later messages must be POSTed to that current assistant: sent to the first one they are answered with the
first one's instructions. The API docs say the reply of the turn that hands over is still the first assistant's.
1. New assistant `merlion-parcel-care`: calm, takes ownership, one question at a time. Model `zai-org/GLM-5.3` (a complaint
   needs a good summary more than speed), voice `Telnyx.Bayan.Amanda`, same speaking and honesty rules (share the text, do not copy it) and company
   facts. `allowed_tools`: `create_escalation_ticket`, `get_parcel_status`. Its flow: prompt `c_care` (it receives the
   conversation so far: do not greet again or re-ask what was said; get a one-line problem if missing, create the ticket,
   read out the number, the no-false-promise rules), speak `c_goodbye`, hangup tool. Telephony on, web calls left off.
2. Main assistant: `allowed_tools` is the other five tools plus nothing else. Remove node `n_escalate`; every edge that led there,
   including the timeouts and the default edges after `resched_off` and `locked`, targets the care assistant. Its rules say: it cannot
   create tickets; say it is passing the caller to the care desk, never that a ticket exists.
3. `deploy.ts`: care assistant before main; idempotent by exact name; `--dry-run` shows both. `validate.ts`: assistant targets are
   valid, both flows are checked, and the two `allowed_tools` lists together cover all six tools with no unknown name.
4. `chat-test.ts`: after every turn send the next one to the conversation's current assistant. Scenarios 6 and 10 end with
   exactly one ticket and the conversation on the care assistant; add a turn where the hand-over needs one. New scenario
   13 `care-cannot-book`: after the hand-over ask to book a slot; no booking tool may run.
5. README (graph, "Tool scoping" section) and docs/architecture.md: the hand-over and why two assistants.
Do not deploy. Commits: care assistant, main graph, deploy and validate, chat tests, docs, each with its tests passing.
