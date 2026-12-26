// Spec 14: numbers arrive in words. Table-driven normalisation tests:
// normalizeTracking and normalizePostcode accept zero/oh/o, one..nine and
// double/triple before a digit, any case, mixed with digits and separators.
// Anything unparseable gives null — never a partial number.

import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeTracking, normalizePostcode } from "../src/tools.ts";

const TRACKING_ACCEPTS: Array<[string, string]> = [
  ["m p 1 0 0 1", "MP1001"],
  ["MP 1001", "MP1001"],
  ["mp1001", "MP1001"],
  ["M-P-1001", "MP1001"],
  ["1001", "MP1001"], // bare digits keep the MP prefix
  ["1 0 0 1", "MP1001"],
  ["m p one zero zero two", "MP1002"],
  ["M P ONE ZERO ZERO TWO", "MP1002"], // any case
  ["em pee 1 double 0 2", "MP1002"], // spoken letters, double before a digit
  ["em pee one oh oh two", "MP1002"],
  ["em pee one double zero one", "MP1001"],
  ["one zero zero one", "MP1001"], // spoken digits alone
  ["m p one triple one", "MP1111"], // triple before a digit word
];

const TRACKING_REJECTS: string[] = [
  "hello", // unknown word
  "", // no digits at all
  "XY1001", // wrong letters
  "MP10012", // five digits
  "MP10022", // five digits (spec-14 reject list)
  "MP one two", // only two digits (spec-14 reject list)
  "m p one zero zero", // only three digits: never a partial number
  "double", // a doubler with no digit after it (spec-14 reject list)
  "double m", // double before a letter, not a digit
  "520123", // a postcode is not a tracking number
];

const POSTCODE_ACCEPTS: Array<[string, string]> = [
  ["52 01 23", "520123"],
  ["5 2 0 1 2 3", "520123"],
  ["52 97 76", "529776"],
  ["five two nine double seven six", "529776"], // spec-14 example
  ["five two nine seven seven six", "529776"],
  ["FIVE TWO NINE SEVEN SEVEN SIX", "529776"], // any case
  ["ONE TWO OH OH THREE FOUR", "120034"],
  ["one two o o three four", "120034"], // o and oh as whole words
  ["zero five two zero one one", "052011"], // leading zero kept
];

const POSTCODE_REJECTS: string[] = [
  "5201", // five digits too few
  "5201234", // one digit too many
  "",
  "five two nine", // three digits short (spec-14 reject list): never a partial
  "double", // nothing to double (spec-14 reject list)
  "SG 520123", // letters are not number words: no digit scraping any more
  "hello 520123", // an unknown word must not leave the digits behind
  "double five", // two digits are not a postcode
  "zero five two zero one one two", // seven digits
];

test("spoken tracking numbers normalise to MP form (table)", () => {
  for (const [input, expected] of TRACKING_ACCEPTS) {
    assert.equal(normalizeTracking(input), expected, input);
  }
});

test("unusable tracking numbers give null, never a partial number (table)", () => {
  for (const input of TRACKING_REJECTS) {
    assert.equal(normalizeTracking(input), null, input);
  }
});

test("spoken postcodes normalise to six digits (table)", () => {
  for (const [input, expected] of POSTCODE_ACCEPTS) {
    assert.equal(normalizePostcode(input), expected, input);
  }
});

test("postcodes that are not six digits give null (table)", () => {
  for (const input of POSTCODE_REJECTS) {
    assert.equal(normalizePostcode(input), null, input);
  }
});
