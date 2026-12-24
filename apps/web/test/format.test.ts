// Dates in the UI are American English with an explicit locale, never the
// runtime's default.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountPath,
  bytes,
  clock,
  editorBehind,
  dateValue,
  dayOf,
  longDate,
  moment,
  momentDay,
  momentOn,
  profilePath,
  setZoneSource,
  shortDate,
  refName,
  relative,
  lasting,
  relativeWords,
  shortRef,
} from "../src/lib/format.ts";

void test("an owned agent's link is its page, whether or not the caller knows it's an agent's", () => {
  assert.equal(profilePath("ines/planner"), "/agents/ines/planner");
  assert.equal(accountPath("ines/planner"), "/agents/ines/planner");
  assert.equal(accountPath("ines/planner", "user"), "/agents/ines/planner");
  assert.equal(accountPath("ines", "user"), "/ines");
  assert.equal(accountPath("builder", "agent"), "/agents/builder");
});

const dec3 = Date.UTC(2026, 11, 3, 14, 3);

void test("long dates are American English: December 3, 2026", () => {
  assert.equal(longDate(dec3), "December 3, 2026");
  assert.equal(longDate(Date.UTC(2026, 0, 31, 23, 59)), "January 31, 2026");
});

void test("past a month, a relative time is the site's day", () => {
  // The year only when it isn't the current one.
  assert.equal(relative(dec3, dec3 + 40 * 86_400_000), "Dec 3, 2026");
  assert.equal(relative(Date.UTC(2026, 9, 6, 9), dec3), "Oct 6");
});

void test("a moment reads in the reader's zone, never UTC: Nov 24, 2026, 3:00 AM PST", () => {
  setZoneSource(() => "America/Los_Angeles");
  assert.equal(moment(Date.UTC(2026, 10, 24, 11)), "Nov 24, 2026, 3:00 AM PST");
  assert.equal(moment(dec3), "Dec 3, 2026, 6:03 AM PST");
  assert.equal(clock(dec3), "6:03 AM PST");
  setZoneSource(() => "Asia/Tokyo");
  assert.equal(moment(dec3), "Dec 3, 2026, 11:03 PM GMT+9");
  setZoneSource(() => undefined);
});

void test("a moment's day is the reader's day; a calendar day never shifts", () => {
  const late = Date.UTC(2026, 11, 4, 3); // Dec 3, 7 PM in Los Angeles
  setZoneSource(() => "America/Los_Angeles");
  assert.equal(longDate(late), "December 3, 2026");
  assert.equal(dayOf(late), "Dec 3, 2026");
  assert.equal(momentDay(late, dec3), "Dec 3");
  assert.equal(relative(late, late + 40 * 86_400_000), "Dec 3, 2026");
  // Days someone chose, or the API's YYYY-MM-DD, read as written in any zone.
  assert.equal(shortDate("2026-12-04", dec3), "Dec 4");
  setZoneSource(() => undefined);
});

void test("where the zone is unknown, a moment reads relative, never as UTC", () => {
  const hour = 3_600_000;
  assert.equal(moment(dec3 - 3 * hour, dec3), "3\u00a0hours ago");
  assert.equal(clock(dec3 + 10 * 60_000, dec3), "in\u00a010\u00a0minutes");
  assert.doesNotMatch(moment(dec3), /UTC/);
});

void test("a state that still holds says how long, and past a month since when", () => {
  const hour = 3_600_000;
  assert.equal(lasting(dec3 - 14 * hour, dec3), "for 14\u00a0hours");
  assert.equal(lasting(dec3 - 1000, dec3), "just now");
  assert.match(lasting(dec3 - 40 * 24 * hour, dec3), /^since [A-Z]/);
});

void test("a relative time's number and unit never part at a line's end", () => {
  const hour = 3_600_000;
  assert.equal(relative(dec3 - 5 * 24 * hour, dec3), "5 days ago");
  assert.equal(relative(dec3 - 2 * hour, dec3), "2 hours ago");
  assert.equal(relative(dec3 - 10 * 60_000, dec3), "10 minutes ago");
  assert.equal(relativeWords(dec3 - 24 * hour, dec3), "1 day ago");
});

void test("a future time reads forward, not as just now", () => {
  const dec3 = Date.UTC(2026, 11, 3);
  const hour = 3_600_000;
  assert.equal(relative(dec3 + 30 * 1000, dec3), "just now");
  assert.equal(relative(dec3 + 10 * 60_000, dec3), "in 10 minutes");
  assert.equal(relative(dec3 + 5 * 24 * hour, dec3), "in 5 days");
  assert.equal(relativeWords(dec3 + 29 * 24 * hour, dec3), "in 29 days");
  assert.equal(relativeWords(dec3 + 24 * hour, dec3), "in 1 day");
  assert.equal(relative(dec3 + 40 * 24 * hour, dec3), "Jan 12, 2027");
});

void test("a size is in B, kB, MB or GB, each 1,000 of the last", () => {
  for (const [n, said] of [
    [0, "0 B"],
    [999, "999 B"],
    [1000, "1 kB"],
    [999_949, "999.9 kB"],
    [999_950, "1 MB"],
    [4_200_000, "4.2 MB"],
    [2_000_000_000, "2 GB"],
  ] as const)
    assert.equal(bytes(n), said);
  assert.equal(bytes(null), "");
});

void test("a ref's short name is what git takes back; its label is for reading", () => {
  // The branch picker links tags by short name: `refs/tags/tag v1` was a 404.
  assert.equal(shortRef("refs/tags/v1"), "v1");
  assert.equal(shortRef("refs/tags/deployed/x/1"), "deployed/x/1");
  assert.equal(shortRef("refs/heads/main"), "main");
  assert.equal(refName("refs/tags/v1"), "tag v1");
});

void test("a day chosen in a date field is the reader's day, across a clock change", () => {
  setZoneSource(() => "America/Los_Angeles");
  const end = "23:59:59.999";
  assert.equal(
    momentOn("2026-10-31", end),
    Date.UTC(2026, 10, 1, 6, 59, 59, 999),
  );
  assert.equal(
    momentOn("2026-11-01", end),
    Date.UTC(2026, 10, 2, 7, 59, 59, 999),
  );
  assert.equal(
    momentOn("2026-03-08", "12:00:00.000"),
    Date.UTC(2026, 2, 8, 19),
  );
  assert.equal(dateValue(Date.UTC(2026, 11, 4, 3)), "2026-12-03");
  setZoneSource(() => "Asia/Tokyo");
  assert.equal(
    momentOn("2026-12-03", "12:00:00.000"),
    Date.UTC(2026, 11, 3, 3),
  );
  setZoneSource(() => undefined);
  assert.equal(
    momentOn("2026-12-03", end),
    Date.UTC(2026, 11, 3, 23, 59, 59, 999),
  );
  for (const no of ["", "2026-02-30", "2026-13-01", "Dec 3", "2026-12-03T00"])
    assert.equal(momentOn(no, end), undefined);
});

void test("a mod's page leads back to its repository's own editor, and nowhere else", () => {
  const back = "/acme/web/edit?ref=main&new=1&path=docs";
  assert.equal(editorBehind("acme/web", back), back);
  for (const other of [
    null,
    "",
    "/acme/web/settings",
    "/acme/other/edit?ref=main",
    "/acme/web/edit/../settings",
    "https://example.com/acme/web/edit",
    "//example.com/acme/web/edit",
    "/\\example.com/acme/web/edit",
    "javascript:alert(1)",
  ])
    assert.equal(editorBehind("acme/web", other), undefined, String(other));
});
