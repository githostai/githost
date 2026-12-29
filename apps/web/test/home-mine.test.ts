import assert from "node:assert/strict";
import { test } from "node:test";
import { mineAnswer, moveOf, pullsOf } from "../src/lib/home/mine-words.ts";
import type { Listed, ReviewRow } from "../src/lib/reviews/read.ts";

type Pull = NonNullable<Listed["pull"]>;
const row = (
  number: number,
  waitingOn: ReviewRow["waitingOn"],
  pull: Partial<Pull> = {},
  entry: Partial<Listed> = {},
): ReviewRow => ({
  entry: {
    repoId: 7,
    kind: "pull",
    number,
    title: `Change ${String(number)}`,
    state: "open",
    authorId: 101,
    createdAt: 0,
    updatedAt: number,
    comments: 0,
    role: "write",
    queue: null,
    ...entry,
    pull: {
      baseRef: "refs/heads/main",
      draft: false,
      reviewState: "none",
      mergeable: "clean",
      waitingOn: { kind: "nobody", accounts: [] },
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      revision: 1,
      verdicts: [],
      failingRequired: [],
      failingUrls: [],
      ...pull,
    },
  } as Listed,
  repo: "harbor/tides",
  author: { name: "ines", kind: "user", forWhom: undefined },
  waitingOn,
});
const says = (...a: Parameters<typeof row>) => moveOf(row(...a), "ines");

void test("moveOf: whose move their own pull request is, said to them", () => {
  assert.deepEqual(says(1, { kind: "reviewers", logins: ["mara"] }), {
    words: "Waiting for mara to review",
    yours: false,
  });
  assert.deepEqual(says(1, { kind: "reviewers", logins: [] }), {
    words: "Waiting for a review",
    yours: false,
  });
  // A team can still review it when nobody was asked by name.
  assert.equal(
    says(1, { kind: "reviewers", logins: [], teams: ["a team"] }).words,
    "Waiting for a team to review",
  );
  assert.equal(
    says(1, { kind: "reviewers", logins: ["mara"], teams: ["a team"] }).words,
    "Waiting for mara and a team to review",
  );
  assert.deepEqual(
    says(
      1,
      { kind: "author", logins: ["ines"] },
      { reviewState: "changes_requested" },
    ),
    { words: "Changes requested: yours to answer", yours: true },
  );
  assert.deepEqual(
    says(1, { kind: "author", logins: ["ines"] }, { failingRequired: ["CI"] }),
    { words: "The required check CI is failing", yours: true },
  );
  assert.deepEqual(says(1, { kind: "merger", logins: ["mara", "ines"] }), {
    words: "Ready for you to merge",
    yours: true,
  });
  assert.deepEqual(says(1, { kind: "merger", logins: ["mara", "bo", "cy"] }), {
    words: "Ready for mara and 2 others to merge",
    yours: false,
  });
  // A draft and a conflict are theirs, whatever else it waits on.
  const reviewers = {
    kind: "reviewers",
    logins: ["mara"],
  } satisfies ReviewRow["waitingOn"];
  assert.equal(says(1, reviewers, { draft: true }).yours, true);
  assert.equal(
    says(1, reviewers, { mergeable: "conflicting" }).words,
    "Conflicts with main: yours to update",
  );
});

void test("pullsOf: theirs to move first, then the newest change", () => {
  const theirs = {
    kind: "reviewers",
    logins: ["mara"],
  } satisfies ReviewRow["waitingOn"];
  const yours = {
    kind: "author",
    logins: ["ines"],
  } satisfies ReviewRow["waitingOn"];
  assert.deepEqual(
    pullsOf([row(1, theirs), row(3, theirs), row(2, yours)], "ines").map(
      (p) => p.number,
    ),
    [2, 3, 1],
  );
});

void test("mineAnswer: says nothing waits only when everything was read", () => {
  const none = {
    ready: 0,
    readyUnread: false,
    pulls: [],
    morePulls: false,
    unread: 0,
    still: "",
  };
  assert.equal(mineAnswer(none), "Nothing's waiting for you.");
  // Something unread may ask for something, whoever wrote it said so or not (githost#1197).
  assert.equal(
    mineAnswer({ ...none, unread: 1 }),
    "There's something you haven't read.",
  );
  assert.equal(
    mineAnswer({ ...none, unread: 3 }),
    "There are 3 things you haven't read.",
  );
  assert.equal(mineAnswer({ ...none, readyUnread: true }), null);
  assert.equal(mineAnswer({ ...none, morePulls: true }), null);
  for (const some of [{ ready: 1 }, { pulls: [{ yours: true }] }])
    assert.equal(
      mineAnswer({ ...none, readyUnread: true, ...some }),
      "Something's waiting for you.",
    );
});

void test("moveOf: approved, it's ready only once its checks are done", () => {
  const approved = (checks: Pull["checks"]) =>
    says(1, { kind: "merger", logins: ["ines"] }, { checks });
  assert.equal(approved("passing").words, "Ready for you to merge");
  assert.equal(approved(null).words, "Ready for you to merge");
  assert.deepEqual(approved("pending"), {
    words: "Approved, but its checks haven't finished",
    yours: false,
  });
  // Its author looks at what didn't succeed.
  assert.deepEqual(approved("failing"), {
    words: "Approved, but a check didn't succeed",
    yours: true,
  });
});
