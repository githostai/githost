// How far back Home looks (lib/home/back.ts, githost#157): the last visit unless today or the week is
// asked for, by the reader's own days.
import assert from "node:assert/strict";
import { test } from "node:test";
import { backOf, sinceWhen } from "../src/lib/home/back.ts";

const at = (iso: string) => Date.parse(iso);

void test("the last visit unless today or the week is asked for, and anything else is the last visit", () => {
  assert.deepEqual([null, "", "today", "week", "year"].map(backOf), [
    null,
    null,
    "today",
    "week",
    null,
  ]);
  assert.equal(sinceWhen(null, 5, "UTC", 10), 5);
  // A first visit has no last time, but today is still today.
  assert.equal(sinceWhen(null, undefined, "UTC", 10), undefined);
  assert.equal(
    sinceWhen("today", undefined, "UTC", at("2026-12-19T15:00Z")),
    at("2026-12-19T00:00Z"),
  );
});

void test("a day is the reader's, not UTC's, and seven of them cross a change of clocks", () => {
  // 02:00 UTC on the 20th is still the evening of the 19th in Los Angeles.
  const now = at("2026-12-20T02:00Z");
  const la = "America/Los_Angeles";
  assert.equal(sinceWhen("today", 1, la, now), at("2026-12-19T08:00Z"));
  assert.equal(sinceWhen("week", 1, la, now), at("2026-12-13T08:00Z"));
  // Clocks went back on November 1: the week began an hour earlier by UTC.
  assert.equal(
    sinceWhen("week", 1, la, at("2026-11-04T20:00Z")),
    at("2026-10-29T07:00Z"),
  );
});
