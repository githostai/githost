import { expect, it } from "vitest";
import { comingDay } from "../src/tools/coming-day.ts";

const NOW = Date.UTC(2026, 11, 26, 14);

it("finds a day or a month still to come, in the words it was written in", () => {
  for (const [text, day] of [
    ["From January 1 adults pay $195", "January 1"],
    ["Prices from 1 January: adults $195", "1 January"],
    ["New prices from January", "January"],
    ["Open again on the 3rd May, not before", "3rd May"],
    ["Closed until May", "May"],
    ["Goes live 2027-01-01.", "2027-01-01"],
    ["For March 3, 2028", "March 3, 2028"],
    ["Since December 1 it's cold. From February it's warmer.", "February"],
  ] as const)
    expect(comingDay(text, NOW), text).toBe(day);
});

it("passes over days gone by, a verb, code and addresses", () => {
  for (const text of [
    "Reported on December 22",
    "Seen on 2026-12-24, and in October",
    "The January 2026 newsletter",
    "It may break. May I?",
    "Marching band page",
    "Run `at January 1`",
    "See [the notes](https://example.com/January/2027-01-01)",
    "",
  ])
    expect(comingDay(text, NOW), text).toBeUndefined();
});
