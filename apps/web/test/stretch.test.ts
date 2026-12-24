// The stretch of Activity a day and an hour mean (lib/events/stretch.ts), on the reader's clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setZoneSource } from "../src/lib/format.ts";
import {
  beside,
  choiceOf,
  chosen,
  dayChoices,
  lengthWord,
  momentWords,
  stretchOf,
  stretchPath,
  stretchWords,
} from "../src/lib/events/stretch.ts";

const now = Date.parse("2026-12-23T17:00:00Z"); // 9 AM in Los Angeles
const inZone = (zone: string): void => setZoneSource(() => zone);
const path = (day: string, hour: string, at = now): string => {
  const s = chosen(day, hour, at);
  return s === undefined ? "none" : stretchPath(s);
};

void test("a day and an hour are the reader's own, and last night is either side of midnight", () => {
  inZone("America/Los_Angeles");
  const two = "/activity?from=2026-12-23T10:00Z&to=2026-12-23T11:00Z";
  assert.equal(path("2026-12-23", "2"), two);
  assert.equal(path("last-night", "2"), two);
  assert.equal(
    path("last-night", "23"),
    "/activity?from=2026-12-23T07:00Z&to=2026-12-23T08:00Z",
  );
  assert.equal(
    path("last-night", ""),
    "/activity?from=2026-12-23T02:00Z&to=2026-12-23T14:00Z",
  );
  assert.equal(
    path("2026-12-22", ""),
    "/activity?from=2026-12-22T08:00Z&to=2026-12-23T08:00Z",
  );
  for (const [day, hour] of [
    ["2026-02-30", "2"],
    ["someday", ""],
    ["2026-12-23", "24"],
    ["2026-12-23", "-1"],
  ] as const)
    assert.equal(path(day, hour), "none");
});

void test("a link opens on the same stretch elsewhere, said in that reader's time", () => {
  const s = stretchOf(
    new URLSearchParams("from=2026-12-23T10:00Z&to=2026-12-23T11:00Z"),
  );
  assert.ok(s !== undefined);
  inZone("America/Los_Angeles");
  assert.equal(stretchWords(s, now), "Today, 2 AM to 3 AM PST");
  assert.deepEqual(choiceOf(s), { day: "2026-12-23", hour: "2" });
  assert.equal(momentWords(s.from - 5 * 3_600_000, now), "yesterday at 9 PM");
  inZone("Asia/Kolkata");
  assert.equal(stretchWords(s, now), "Today, 3:30 PM to 4:30 PM GMT+5:30");
  for (const q of [
    "",
    "from=2026-12-23T10:00Z",
    "from=2026-12-23T11:00Z&to=2026-12-23T10:00Z",
    "from=yesterday&to=today",
  ])
    assert.equal(stretchOf(new URLSearchParams(q)), undefined);
});

void test("a day the clocks change on is its own length, and so are the days beside it", () => {
  inZone("America/Los_Angeles");
  const at = Date.parse("2026-11-03T20:00:00Z");
  const sunday = chosen("2026-11-01", "", at);
  assert.ok(sunday !== undefined);
  assert.equal((sunday.to - sunday.from) / 3_600_000, 25);
  assert.equal(stretchWords(sunday, at), "Nov 1");
  const monday = beside(sunday, 1);
  assert.deepEqual(monday, chosen("2026-11-02", "", at));
  assert.deepEqual(beside(monday, -1), sunday);
  const night = chosen("last-night", "", at);
  assert.ok(night !== undefined);
  assert.equal(stretchWords(night, at), "Yesterday, 6 PM to today, 6 AM PST");
  assert.deepEqual(
    [night, sunday, { from: 0, to: 3_600_000 }, { from: 0, to: 90_000 }].map(
      lengthWord,
    ),
    ["12 hours", "day", "hour", "stretch"],
  );
});

void test("the days to choose from go back as far as the feed, each once", () => {
  inZone("America/Los_Angeles");
  const all = dayChoices(now);
  assert.deepEqual(
    all.slice(0, 4).map((d) => d.text),
    ["Today", "Last night", "Yesterday", "Mon, Dec 21"],
  );
  assert.equal(new Set(all.map((d) => d.value)).size, 92);
  assert.equal(all.at(-1)?.value, "2026-09-24");
});
