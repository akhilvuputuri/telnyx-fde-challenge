// Spec 36: browser calls switched on in code. The main assistant's
// telephony_settings gains supports_unauthenticated_web_calls — there is no
// phone number yet and the GET /call page reaches the assistant through it.
// The care assistant is not changed: callers reach it only by hand-over.

import test from "node:test";
import assert from "node:assert/strict";

import {
  CALL_TIME_LIMIT_SECS,
  CARE_ASSISTANT_ID_PLACEHOLDER,
  assistantPayload,
  careAssistantPayload,
} from "../config.ts";

const MAIN = assistantPayload("<tool>", "<mcp>", CARE_ASSISTANT_ID_PLACEHOLDER);
const CARE = careAssistantPayload("<tool>", "<mcp>");

test("the main assistant takes unauthenticated browser calls", () => {
  const settings = MAIN.telephony_settings;
  assert.equal(settings.supports_unauthenticated_web_calls, true);
  assert.equal(settings.time_limit_secs, CALL_TIME_LIMIT_SECS);
});

test("the care assistant does not take browser calls", () => {
  const settings = CARE.telephony_settings;
  assert.equal("supports_unauthenticated_web_calls" in settings, false);
  assert.equal(settings.time_limit_secs, CALL_TIME_LIMIT_SECS);
});
