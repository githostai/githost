// Starting a program from one page (lib/start-program.ts, auth's proposal-words.ts): the names it suggests, and the
// words it writes.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { leadsAfter } from "@githost/auth/proposal-defaults";
import { agentsFile, firstMessage } from "@githost/auth/proposal-words";
import {
  anotherName,
  answerWords,
  leadFor,
  whoReads,
  leadNameWrong,
  nameFrom,
  repoNameWrong,
  titleFrom,
  shownOf,
  understoodAt,
  wholeAt,
  nextGoal,
} from "../src/lib/start-program.ts";

void test("a name comes from what they want, and there's none where nothing makes one", () => {
  strictEqual(
    nameFrom(
      "I want a site where people can look up old street names in Lisbon.",
    ),
    "old-street-names-lisbon",
  );
  strictEqual(nameFrom("Um guia de pássaros"), "um-guia-de-passaros");
  // What somebody typed in a real chat: it was id-little-page-tells.
  strictEqual(
    nameFrom(
      "I'd like a little web page that tells me what to cook tonight from what\u2019s in my fridge. Can you get that made?",
    ),
    "cook-tonight-fridge",
  );
  strictEqual(
    nameFrom("We don't know our children's shoes"),
    "know-childrens-shoes",
  );
  strictEqual(nameFrom("I want an app."), "");
  strictEqual(nameFrom("私の庭の記録"), "");
  strictEqual(nameFrom(""), "");
  for (const n of ["a", "old.names_1-2"]) strictEqual(repoNameWrong(n), null);
  for (const n of ["", ".", "..", "two words", "x".repeat(101)])
    ok(repoNameWrong(n) !== null, n);
});

void test("a lead whose name is taken is offered another it can have, never the same one", () => {
  const names = [
    anotherName("lead", "valley-birds"),
    anotherName("valley-birds-lead", "valley-birds"),
    anotherName("x".repeat(39), "..."),
    anotherName("lead", "y".repeat(100)),
  ];
  for (const n of names) strictEqual(leadNameWrong(n), null, n);
  strictEqual(names[0], "valley-birds-lead");
  strictEqual(names[1], "valley-birds-lead-2");
  // The 34th letter is a hyphen, and the next would be too.
  for (const r of ["neighbors-reserve-seats-harborside-choir", "-old.site-"])
    for (const n of [leadFor(r, true), ...leadsAfter(leadFor(r, true))])
      strictEqual(leadNameWrong(n), null, n);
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
  ok(plain.includes("### What's ready"), "what's finished has its own heading");
  ok(plain.includes("### What I need from you"), "so does a question");
  ok(!plain.includes("Claude's reading") && !plain.includes("AGENTS.md"));
  ok(
    firstMessage({ ...of, older: true }).includes(
      "AGENTS.md has an earlier version",
    ),
  );
  ok(firstMessage({ ...of, understood: "Birds" }).includes("> Birds"));
  // One comment says the whole of it, and an answer only what changed (githost#1000).
  ok(plain.includes("edit it so it's true again"));
  ok(plain.includes("only what's different now"));
});

void test("what the lead understood is its newest under that heading, else its first words", () => {
  const lead = (text: string) => ({ byLead: true, text });
  const you = (text: string) => ({ byLead: false, text });
  const first = lead("### What I understood\n\nBirds.");
  strictEqual(understoodAt([]), -1);
  strictEqual(understoodAt([you("### What I understood")]), -1);
  strictEqual(understoodAt([you("Hello"), lead("On it."), lead("More")]), 1);
  strictEqual(understoodAt([first, you("Nesting ones"), lead("Yes.")]), 0);
  // First words under no such heading aren't the whole of it.
  strictEqual(wholeAt([you("Hello"), lead("On it.")]), -1);
  strictEqual(wholeAt([first, you("Nesting ones"), lead("Yes.")]), 0);
  strictEqual(
    understoodAt([first, you("Nesting ones"), first, lead("Yes.")]),
    2,
  );
});

void test("everything said stays on the page while it fits, and past that the lead's older words go first", () => {
  const you = (text: string) => ({ byLead: false, text });
  const lead = (text: string) => ({ byLead: true, text });
  const understood = lead("### What I understood\nA list.");
  // Not yet, what it understood anew because of that, and Done: every word stays, the first version's too.
  const walked = [
    understood,
    lead("### What's ready"),
    you(answerWords("not_yet", "The name.")),
    understood,
    lead("### What's ready"),
    you(answerWords("done", "It's there.")),
  ];
  deepStrictEqual(shownOf(walked, 8), [0, 1, 2, 3, 4, 5]);
  // Too many: the newest, what it understood, and theirs with what the last of them answered.
  deepStrictEqual(shownOf(walked, 4), [2, 3, 4, 5]);
  const many = [you("Hi"), lead("a"), ...walked, lead("b"), lead("c")];
  deepStrictEqual(shownOf(many, 7), [0, 4, 5, 6, 7, 8, 9]);
  // More of theirs than fit: their newest.
  const theirs = [understood, ...["a", "b", "c", "d"].map(you)];
  deepStrictEqual(shownOf(theirs, 3), [0, 3, 4]);
  deepStrictEqual(shownOf([], 6), []);
});

void test("an answer reads on the issue as what it was, with what was missing, and stays on the page", () => {
  strictEqual(answerWords("not_yet", " No tents. "), "**Not yet:** No tents.");
  strictEqual(answerWords("done", "It works."), "**Done:** It works.");
  // Who can read it there is said before it's sent; one whose repository can't be read isn't called private.
  ok(whoReads("ada/birds", true).includes("ada/birds is public, so anyone"));
  for (const known of [false, null])
    ok(whoReads("ada/birds", known).endsWith("who can read ada/birds."));
  // Between one version and the next, however many there are since.
  const lead = (text: string) => ({ byLead: true, text });
  const said = [
    lead("### What I understood"),
    lead("### What's ready"),
    { byLead: false, text: answerWords("not_yet", "No tents.") },
    ...["a", "b", "c", "d"].map(lead),
  ];
  deepStrictEqual(shownOf(said, 5), [0, 1, 2, 5, 6]);
});

void test("what's next is its lead's goal: how it begins, past a first sentence that's only thanks", () => {
  strictEqual(
    nextGoal("Thank you!\n\nNow add  owls."),
    "Thank you! Now add owls.",
  );
  const long = nextGoal(`Thanks. ${"Add owls. ".repeat(60)}`);
  ok(/^Thanks\. Add owls\..*\u2026$/.test(long), long);
  ok(long.length <= 240);
  // With no word to cut at, it's cut all the same.
  strictEqual(nextGoal("x".repeat(500)).length, 240);
});
