// Starting a program from one page (lib/start-program.ts, lib/account/this-start.ts): the names it suggests, the
// words it writes, and when a press after a lost answer may take what holds a name as its own.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import {
  leadGrant,
  leadIsThisStart,
  repositoryIsThisStart,
} from "../src/lib/account/this-start.ts";
import {
  agentsFile,
  firstMessage,
  nameFrom,
  repoNameWrong,
  titleFrom,
  understoodAt,
} from "../src/lib/start-program.ts";

void test("a name comes from what they want, and there's none where nothing makes one", () => {
  strictEqual(
    nameFrom(
      "I want a site where people can look up old street names in Lisbon.",
    ),
    "old-street-names-lisbon",
  );
  strictEqual(nameFrom("Um guia de pássaros"), "um-guia-de-passaros");
  strictEqual(nameFrom("I want an app."), "");
  strictEqual(nameFrom("私の庭の記録"), "");
  strictEqual(nameFrom(""), "");
  for (const n of ["a", "old.names_1-2"]) strictEqual(repoNameWrong(n), null);
  for (const n of ["", ".", "..", "two words", "x".repeat(101)])
    ok(repoNameWrong(n) !== null, n);
});

void test("a title is their first sentence, cut at a word", () => {
  strictEqual(titleFrom("  A bird guide. For our valley."), "A bird guide.");
  strictEqual(
    titleFrom("Version 2.5 of the guide\nand more"),
    "Version 2.5 of the guide",
  );
  const long = titleFrom("word ".repeat(60));
  ok(long.length <= 100 && long.endsWith("word…"), long);
});

void test("AGENTS.md quotes every line they wrote, so none of it is a heading or a file to bring in", () => {
  const words =
    "A guide.\n\n# Not a heading\n@secrets.md\r\nThe end\r@alone.md";
  const file = agentsFile({
    name: "guide",
    person: "ines",
    words,
    understood: "@too",
  });
  for (const line of [
    "> A guide.",
    ">",
    "> # Not a heading",
    "> @secrets.md",
    "> The end",
    "> @alone.md",
    "> @too",
  ])
    ok(file.split(/[\r\n]/).includes(line), line);
  deepStrictEqual(
    file.split(/[\r\n]/).filter((l) => l.startsWith("# ") || l.startsWith("@")),
    ["# guide"],
  );
  ok(
    !agentsFile({ name: "g", person: "ines", words, understood: " " }).includes(
      "What Claude took",
    ),
  );
});

void test("the lead is told its issue, its budget, and what a chat understood as a reading to check", () => {
  const of = {
    person: "@ines",
    issue: "ines/guide#1",
    amount: "$20",
    understood: "",
    older: false,
  };
  const plain = firstMessage(of);
  ok(plain.includes("ines/guide#1") && plain.includes("You have $20"));
  ok(!plain.includes("Claude's reading") && !plain.includes("AGENTS.md"));
  ok(
    firstMessage({ ...of, older: true }).includes(
      "AGENTS.md has an earlier version",
    ),
  );
  ok(firstMessage({ ...of, understood: "Birds" }).includes("> Birds"));
});

void test("what the lead understood is its newest under that heading, else its first words", () => {
  const lead = (text: string) => ({ byLead: true, text });
  const you = (text: string) => ({ byLead: false, text });
  const first = lead("### What I understood\n\nBirds.");
  strictEqual(understoodAt([]), -1);
  strictEqual(understoodAt([you("### What I understood")]), -1);
  strictEqual(understoodAt([you("Hello"), lead("On it."), lead("More")]), 1);
  strictEqual(understoodAt([first, you("Nesting ones"), lead("Yes.")]), 0);
  strictEqual(
    understoodAt([first, you("Nesting ones"), first, lead("Yes.")]),
    2,
  );
});

const SINCE = 1_000;

void test("a repository is this start's only if it's new, empty and as visible as the page said", () => {
  const held = {
    empty: true,
    repo: { createdAt: SINCE, visibility: "private" },
  };
  ok(repositoryIsThisStart(held, "private", SINCE));
  ok(!repositoryIsThisStart(held, "public", SINCE));
  ok(!repositoryIsThisStart(held, "private", SINCE + 1));
  ok(!repositoryIsThisStart({ ...held, empty: false }, "private", SINCE));
});

void test("a lead is this start's only if it's new, theirs, has exactly this access and budget, and never ran", () => {
  const start = { since: SINCE, makerId: 7, repoId: 3, budget: 20_000_000 };
  const held = {
    createdAt: SINCE,
    creatorId: 7,
    grant: leadGrant(3),
    budget: 20_000_000,
    sessions: 0,
  };
  ok(leadIsThisStart(held, start));
  for (const other of [
    { createdAt: SINCE - 1 },
    { creatorId: 8 },
    { creatorId: null },
    { grant: null },
    { grant: leadGrant(4) },
    { budget: null },
    { budget: 21_000_000 },
    { sessions: 1 },
  ])
    ok(!leadIsThisStart({ ...held, ...other }, start), JSON.stringify(other));
});
