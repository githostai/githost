// lib/feedrows.ts: consecutive updates to one ref become one run only when they moved it the same
// way (the same reason, and forced or not).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { GitEvent } from "../src/lib/api.ts";
import {
  byDay,
  excerpt,
  feedRows,
  gist,
  ownersIn,
} from "../src/lib/feedrows.ts";

const push = (
  id: number,
  over: { reason?: "push" | "restore"; forced?: boolean; by?: string } = {},
): GitEvent => ({
  id,
  cursor: "",
  at: 1000 - id,
  repo: "ada/atlas",
  agent: "builder-1",
  kind: "agent",
  type: "ref.updated",
  ref: "refs/heads/main",
  old: "a".repeat(40),
  new: "b".repeat(40),
  title: null,
  reason: over.reason ?? "push",
  ...(over.forced === undefined ? {} : { forced: over.forced }),
  ...(over.by === undefined ? {} : { on_behalf_of: { login: over.by } }),
});

void test("a force push and a restore stand apart from the plain pushes around them", () => {
  const rows = feedRows([
    push(1, { forced: false }),
    push(2, { forced: false }),
    push(3, { forced: true }),
    push(4, { reason: "restore", forced: true }),
    push(5, { forced: false }),
  ]);
  assert.deepEqual(
    rows.map((r) => ("run" in r ? r.run.map((e) => e.id) : [r.one.id])),
    [[1, 2], [3], [4], [5]],
  );
});

void test("an agent's owner comes from its login where no push in view says it", () => {
  const by = (agent: string): GitEvent => ({ ...push(1), agent });
  const pushed = { ...push(2, { by: "mara" }), agent: "harbor/lead" };
  assert.deepEqual(
    [
      ...ownersIn([
        by("harbor/reviewer"),
        by("mara"),
        by("harbor/lead"),
        pushed,
      ]),
    ],
    [
      ["harbor/lead", "mara"],
      ["harbor/reviewer", "harbor"],
    ],
  );
});

void test("what a message says first stops at its list, unless the words lead into it", () => {
  assert.equal(
    gist(
      "I can't push.\n\n**What I need:** a role.\n\n- tests pass\n- it's ready",
    ),
    "I can't push. What I need: a role.",
  );
  assert.equal(
    gist(
      "**What I need from you:**\n\n1. a role in\n   `ada/atlas`\n2. a key\n\nThe rest is done.",
    ),
    "What I need from you: a role in ada/atlas; a key",
  );
  assert.equal(gist("- one\n- two"), "one; two");
  assert.equal(gist("Done.\r\nIt's merged."), "Done. It's merged.");
});

void test("a comment's excerpt reads as words, whole or cut short", () => {
  const image =
    "left\n\n![Blue between two words.](https://githost.example/i/a_b_c.png)\n\nright";
  assert.equal(excerpt(image), "left (image: Blue between two words.) right");
  // The body was cut inside the address, or inside the words (lib/events/read.ts bodyOf).
  assert.equal(
    excerpt("left ![Blue between two words.](https://githost.ex…"),
    "left (image: Blue between two words.)…",
  );
  assert.equal(excerpt("left ![Blue betw…"), "left (image: Blue betw)…");
  assert.equal(excerpt("![](https://x.example/a.png)"), "(image)");
  assert.equal(
    excerpt("See [the plan](https://x.example/a_(b)) and [more](https://x.ex…"),
    "See the plan and more…",
  );
  assert.equal(
    excerpt("## Walked\n\n> it was **wrong**\n\nNow _right_, ***really***."),
    "Walked it was wrong Now right, really.",
  );
  assert.equal(
    excerpt(
      "I ran both.\n\n| Case | Now |\n|---|---|\n| One | passes |\n\nDone.",
    ),
    "I ran both. (table) Done.",
  );
  assert.equal(excerpt("I ran both.\n\n| Failure…"), "I ran both. (table)…");
  assert.equal(excerpt("either a | b"), "either a | b");
  // A name's underscores, a lone star and a list in brackets are what was written.
  assert.equal(
    excerpt("`merge_commit_sha` and head_repo_id, 2 * 3 * 4, [x] done"),
    "merge_commit_sha and head_repo_id, 2 * 3 * 4, [x] done",
  );
});

void test("a run of pushes ends with its day, and each day has its own rows", () => {
  const dayOf = (at: number): string => (at > 997 ? "today" : "yesterday");
  const days = byDay(
    feedRows(
      [1, 2, 3, 4].map((n) => push(n)),
      dayOf,
    ),
    dayOf,
  );
  assert.deepEqual(
    days.map((d) => [
      d.day,
      d.at,
      d.rows.map((r) => ("run" in r ? r.run.map((e) => e.id) : [r.one.id])),
    ]),
    [
      ["today", 999, [[1, 2]]],
      ["yesterday", 997, [[3, 4]]],
    ],
  );
});
