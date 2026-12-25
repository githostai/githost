// What the question before Base permissions go says when nobody loses a repository (githost#1063).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type BaseOnly,
  lossLines,
  nobodyLoses,
} from "../src/lib/account/base-only.ts";

const only = (
  count: number,
  keep: number,
  losses: { repositories: number; count: number } | undefined,
): BaseOnly => ({
  count,
  logins: [],
  more: false,
  keep,
  losses:
    losses === undefined
      ? undefined
      : { ...losses, people: [], agents: { count: 0, names: [] } },
});

void test("with none but public repositories nobody loses one, whoever has only the base role", () => {
  const said = "harbor has none that aren't public";
  assert.equal(
    nobodyLoses(only(3, 0, { repositories: 0, count: 0 }), "harbor"),
    said,
  );
  assert.equal(
    nobodyLoses(only(0, 0, { repositories: 0, count: 0 }), "harbor"),
    said,
  );
});

void test("an organization of owners has nobody to lose one", () => {
  assert.equal(
    nobodyLoses(only(0, 0, { repositories: 4, count: 0 }), "harbor"),
    "harbor has no members besides its owners",
  );
});

void test("members who were given every one keep them", () => {
  assert.equal(
    nobodyLoses(only(0, 2, { repositories: 4, count: 0 }), "harbor"),
    "each member has every one from a team, or was given it directly",
  );
});

void test("it's silent where somebody loses one, or it isn't known", () => {
  for (const o of [
    only(1, 0, { repositories: 4, count: 0 }),
    only(0, 1, { repositories: 4, count: 1 }),
    only(0, 200, undefined),
  ])
    assert.equal(nobodyLoses(o, "harbor"), undefined);
});

const harbor: BaseOnly = {
  count: 1,
  logins: ["ruth"],
  more: false,
  keep: 3,
  losses: {
    repositories: 3,
    count: 3,
    people: ["tomas", "ines", "noor"].map((login) => ({
      login,
      count: 2,
      names: ["harbor/books", "harbor/charts"],
      keeps: {
        count: login === "noor" ? 5 : 1,
        names:
          login === "noor"
            ? ["harbor/a", "harbor/b", "harbor/c"]
            : ["harbor/host"],
      },
    })),
    agents: { count: 4, names: ["ruth/scribe", "harbor/charter"] },
  },
};
const words = (o: BaseOnly, done: boolean, was: "read" | "write" = "read") =>
  lossLines(o, "harbor", was, done).map((l) => [
    l.lead,
    l.text,
    ...(l.each ?? []),
  ]);

void test("the question says who loses what, what they keep, and which agents lose it with them", () => {
  assert.deepEqual(words(harbor, false), [
    [
      "Lose every repository that isn't public:",
      "ruth. This is all that lets them in.",
    ],
    [
      "Lose some, and keep what a team or somebody gave them:",
      "",
      "tomas and ines each lose 2: books and charts. They keep host.",
      "noor loses 2: books and charts. noor keeps a, b, c and 2 more.",
    ],
    [
      "Agents that lose a repository with their person:",
      "ruth/scribe, harbor/charter and 2 more. An agent can do no more than the person it acts for, so work under way there may stop.",
    ],
  ]);
});

void test("once it's done the same list says what happened", () => {
  assert.deepEqual(words(harbor, true), [
    [
      "Lost every repository that isn't public:",
      "ruth. This was all that let them in.",
    ],
    [
      "Lost some, and keep what a team or somebody gave them:",
      "",
      "tomas and ines each lost 2: books and charts. They keep host.",
      "noor lost 2: books and charts. noor keeps a, b, c and 2 more.",
    ],
    [
      "Agents that lost a repository with their person:",
      "ruth/scribe, harbor/charter and 2 more. An agent can do no more than the person it acts for, so work under way there may stop.",
    ],
  ]);
});

void test("no agent loses one is said flatly only where it was Read, and not where it isn't known", () => {
  const none = {
    ...harbor,
    losses:
      harbor.losses === undefined
        ? undefined
        : { ...harbor.losses, agents: { count: 0, names: [] } },
  };
  assert.deepEqual(words(none, false).at(-1), [
    "Agents:",
    "none of theirs loses a repository.",
  ]);
  assert.deepEqual(words(none, false, "write").at(-1), [
    "Agents:",
    "none of theirs loses a repository. Where a person can do less, theirs can too.",
  ]);
  assert.match(
    words({ ...harbor, losses: undefined }, false).at(-1)?.[1] ?? "",
    /theirs may stop too/,
  );
});
