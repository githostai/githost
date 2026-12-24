// What an environment asks of a job, in words (src/lib/environment-words.ts), and its audit entries.
import { strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { ruleWords } from "../src/lib/account/rule-words.ts";
import {
  oneOfThem,
  onlySide,
  rulesWords,
  waitFor,
  youFirst,
} from "../src/lib/environment-words.ts";

const NONE = { waitMinutes: 0, reviewers: [], refs: null } as const;

void test("names reviewers, whichever number there are", () => {
  strictEqual(oneOfThem(["ines"]), "ines");
  strictEqual(oneOfThem(["ines", "mara"]), "ines or mara");
  strictEqual(
    oneOfThem(["ines", "mara", "@geo/ops"]),
    "ines, mara or @geo/ops",
  );
});

void test("a reader who's among them is you, first", () => {
  strictEqual(oneOfThem(youFirst(["bea"], "bea")), "you");
  strictEqual(oneOfThem(youFirst(["mara", "bea"], "bea")), "you or mara");
  strictEqual(oneOfThem(youFirst(["mara", "bea"], "ada")), "mara or bea");
  strictEqual(oneOfThem(youFirst(["mara"], undefined)), "mara");
});

void test("a wait is in the largest unit it's whole in", () => {
  strictEqual(waitFor(1), "1 minute");
  strictEqual(waitFor(90), "90 minutes");
  strictEqual(waitFor(120), "2 hours");
  strictEqual(waitFor(1440), "1 day");
  strictEqual(waitFor(43_200), "30 days");
});

void test("an environment's rules are a line", () => {
  strictEqual(rulesWords(NONE), "Any job can deploy there.");
  strictEqual(
    rulesWords({
      waitMinutes: 10,
      reviewers: ["ines", "mara"],
      refs: {
        policies: [
          { name: "main", type: "branch" },
          { name: "v*", type: "tag" },
        ],
      },
    }),
    "Needs approval from ines or mara; waits 10 minutes; only from main or tag v*.",
  );
  strictEqual(
    rulesWords({ ...NONE, refs: { policies: [] } }),
    "From no branch or tag yet.",
  );
  strictEqual(
    rulesWords({ ...NONE, refs: "protected" }),
    "Only from protected branches.",
  );
});

void test("says whose runs nobody could approve", () => {
  strictEqual(onlySide([]), undefined);
  strictEqual(onlySide(["ada"]), "ada");
  strictEqual(onlySide(["ada", "ada/fixer"]), "ada");
  strictEqual(onlySide(["ada", "bea"]), undefined);
  strictEqual(onlySide(["ada", null]), undefined);
  strictEqual(onlySide([null]), undefined);
});

void test("the audit log says the rules in words, and no id", () => {
  strictEqual(
    ruleWords({
      environment: "production",
      waitMinutes: 0,
      preventSelfReview: false,
      reviewers: [],
      refs: null,
    }),
    "Asks nothing before a deployment.",
  );
  strictEqual(
    ruleWords({
      environment: "production",
      waitMinutes: 60,
      preventSelfReview: true,
      reviewers: [
        { kind: "account", id: 101 },
        { kind: "team", id: 8_000_001 },
      ],
      refs: { policies: [{ id: 1, name: "main", type: "branch" }] },
    }),
    "Asks for approval by one of 2 reviewers, someone other than whoever started the run, a wait of 1 hour and main only.",
  );
});
