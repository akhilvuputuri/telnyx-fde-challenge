// Spec 23: `callerPhone` must read a caller's phone out of Telnyx's
// end-user target, and refuse everything that is not a phone number. Web
// visitors arrive as gencred<random>@sip.telnyx.com.au, and digitsOnly once
// scraped the digits out of that random name into a caller profile, so a web
// visitor was greeted by a name another visitor had verified and two
// visitors could share one profile. Table-driven like normalise.test.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import { callerPhone } from "../src/util.ts";

const ACCEPTS: Array<[string, string]> = [
  ["+6591234501", "6591234501"],
  ["+65 9123 4501", "6591234501"],
  ["sip:+6591234501@host", "6591234501"],
  ["tel:+6591234501", "6591234501"],
  ["6591234501", "6591234501"],
  ["(+65) 9123-4501", "6591234501"],
  ["12345678", "12345678"], // 8 digits is the floor (a bare local number)
];

const REJECTS: string[] = [
  "gencred7pfC7pXqWz9BdK@sip.telnyx.com.au", // the measured web visitor target
  "anonymous@anonymous.invalid",
  "{{telnyx_end_user_target}}", // an unfilled placeholder
  "", // nothing at all
  "1234567", // 7 digits: one too few
  "1234567890123456", // 16 digits: one too many
  "gencred 7pf C7p", // letters with digits in them
  "@sip.telnyx.com.au", // no user part
];

test("callerPhone reads phone numbers out of the end-user target (table)", () => {
  for (const [input, expected] of ACCEPTS) {
    assert.equal(callerPhone(input), expected, input);
  }
});

test("callerPhone refuses everything that is not a phone number (table)", () => {
  for (const input of REJECTS) {
    assert.equal(callerPhone(input), "", input);
  }
});
