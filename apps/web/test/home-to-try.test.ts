// What Home says there is to try (lib/home/to-try.ts, githost/githost#716).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Home } from "@githost/rest/home";
import { TO_TRY_SHOWN, toTryOf } from "../src/lib/home/to-try.ts";

type Offer = Home["to_try"]["offers"][number];
const offer = (number: number, over: Partial<Offer> = {}): Offer => ({
  repository_id: 5,
  issue: { number, title: "The tide page" },
  words: "You can see tomorrow's tides.",
  href: "https://www.tides.example/tomorrow",
  image: null,
  comment_id: null,
  pull_number: null,
  author_id: 7,
  opened_by_you: false,
  closed_at: "2026-12-10T00:00:00Z",
  ...over,
});
const NAMES = new Map([[5, "mara/tides"]]);
const of = (...offers: Offer[]) =>
  toTryOf(
    offers,
    NAMES,
    (id) => (id === 7 ? "mara/ebb" : "?"),
    (o, repo) => repo === "mara/tides" && o.pull_number === 9,
  );

void test("each says where its button goes: the site by name, or nothing for a page here", () => {
  const [there, here] = of(offer(1), offer(2, { href: "/mara/tides/wiki" }));
  assert.deepEqual(
    [there?.site, there?.agent, there?.issue],
    ["tides.example", "mara/ebb", "/mara/tides/issues/1"],
  );
  assert.equal(here?.site, null);
});

void test("where its comment says more than that sentence, it leads to the rest", () => {
  const [all, more, merged] = of(
    offer(1),
    offer(2, { comment_id: 40 }),
    offer(3, { pull_number: 9 }),
  );
  assert.equal(all?.rest, null);
  assert.equal(more?.rest, "/mara/tides/issues/2#issuecomment-40");
  assert.equal(merged?.rest, "/mara/tides/pull/9");
  // Merged by the reader, who was there: the page's first line leaves it out (githost#1085).
  assert.deepEqual([all?.yours, merged?.yours], [false, true]);
});

void test("three at most, in the order they came, and none in a repository the reader can't read", () => {
  assert.deepEqual(
    of(
      offer(1, { repository_id: 6 }),
      offer(2),
      offer(3),
      offer(4),
      offer(5),
    ).map((t) => t.number),
    [2, 3, 4],
  );
  assert.equal(TO_TRY_SHOWN, 3);
});
