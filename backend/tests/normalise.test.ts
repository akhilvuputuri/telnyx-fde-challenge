import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeTracking, normalizePostcode } from "../src/tools.ts";

test("voiced tracking numbers normalise to MP form", () => {
  assert.equal(normalizeTracking("m p 1 0 0 1"), "MP1001");
  assert.equal(normalizeTracking("MP 1001"), "MP1001");
  assert.equal(normalizeTracking("mp1001"), "MP1001");
  assert.equal(normalizeTracking("M-P-1001"), "MP1001");
  assert.equal(normalizeTracking("1001"), "MP1001"); // bare digits get the prefix
});

test("unusable tracking numbers are rejected", () => {
  assert.equal(normalizeTracking("MP10012"), null); // five digits
  assert.equal(normalizeTracking("hello"), null);
  assert.equal(normalizeTracking(""), null);
  assert.equal(normalizeTracking("XY1001"), null); // wrong letters
});

test("voiced postcodes normalise to six digits", () => {
  assert.equal(normalizePostcode("52 01 23"), "520123");
  assert.equal(normalizePostcode("5 2 0 1 2 3"), "520123");
  assert.equal(normalizePostcode("SG 520123"), "520123");
});

test("postcodes that are not six digits are rejected", () => {
  assert.equal(normalizePostcode("5201"), null);
  assert.equal(normalizePostcode("5201234"), null);
  assert.equal(normalizePostcode(""), null);
});
