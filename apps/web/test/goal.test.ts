// A goal as a person types it in a form, and as the pages show it: an issue, words, or an issue
// with words after it. A file is never a goal.
import { strict as assert } from "node:assert";
import { describe, test } from "node:test";
import {
  GOAL_TEXT_MAX,
  SETS_GOAL,
  goalInput,
  goalOfAsk,
  goalOfKey,
  goalWords,
  parseGoal,
  wordsStart,
} from "../src/lib/goal.ts";

void describe("a goal typed in a form", () => {
  void test("is an issue, with words or without, or words alone", () => {
    assert.deepEqual(parseGoal(" mona/site#12 "), {
      repo: "mona/site",
      number: 12,
    });
    // A file isn't a goal: an issue goes by its number.
    assert.equal(parseGoal("mona/site/issues/next.md"), undefined);
    assert.deepEqual(parseGoal("mona/site#12: only the mobile half"), {
      repo: "mona/site",
      number: 12,
      text: "only the mobile half",
    });
    assert.deepEqual(parseGoal("Make the login page load in under a second"), {
      text: "Make the login page load in under a second",
    });
    assert.equal(parseGoal("  "), null);
  });

  void test("refuses an issue mistyped, and words past the most", () => {
    assert.equal(parseGoal("mona/site#x"), undefined);
    assert.equal(parseGoal("mona/site#12x"), undefined);
    assert.equal(parseGoal("x".repeat(GOAL_TEXT_MAX + 1) + " y"), undefined);
  });

  void test("shows again as it was typed", () => {
    for (const typed of [
      "mona/site#12",
      "mona/site#12: only the mobile half",
      "Make the login page load in under a second",
    ])
      assert.equal(goalInput(parseGoal(typed) ?? null), typed);
  });
});

void describe("what somebody asks a new agent for", () => {
  void test("is a goal by its first line, with the rest as the brief", () => {
    assert.equal(goalOfAsk(" \n "), null);
    assert.deepEqual(goalOfAsk("  Count the  lamps\t"), {
      goal: { text: "Count the lamps" },
      brief: null,
    });
    assert.deepEqual(
      goalOfAsk("Count the lamps\r\n\r\nThe north pier too.\n- twice"),
      {
        goal: { text: "Count the lamps" },
        brief: "The north pier too.\n- twice",
      },
    );
    // Words, whatever they look like: an issue has a box of its own.
    assert.deepEqual(goalOfAsk("mona/site#12")?.goal, { text: "mona/site#12" });
  });

  void test("too long for a goal, it's cut there and whole in the brief", () => {
    const long = "Count every lamp. ".repeat(200).trim();
    const asked = goalOfAsk(long);
    const goal = asked?.goal ?? { text: "" };
    assert.match(goal.text ?? "", /…$/);
    assert.ok((goal.text?.length ?? 0) <= GOAL_TEXT_MAX);
    assert.equal(asked?.brief, long);
    const most = "x".repeat(GOAL_TEXT_MAX);
    assert.deepEqual(goalOfAsk(most), { goal: { text: most }, brief: null });
  });

  void test("becomes its goal only where the form said so, and never in place of one the form didn't show", () => {
    const what = "Count the lamps\n\nThe north pier too.";
    const goal = {
      goal: { text: "Count the lamps" },
      message: "The north pier too.",
    };
    const alone = { goal: null, message: what };
    const hers = { setAt: 5, setBy: 7 };
    assert.deepEqual(wordsStart(what, SETS_GOAL, null, 7), goal);
    // The form didn't say everyone in the organization can read the first line: it was open since before, or the
    // agent's goal ended meanwhile.
    assert.deepEqual(wordsStart(what, "", null, 7), alone);
    // It was given a goal since the form was drawn.
    assert.deepEqual(wordsStart(what, SETS_GOAL, hers, 7), alone);
    // Their own, offered back to change: that one, and no newer one, nor anybody else's.
    assert.deepEqual(wordsStart(what, "5", hers, 7), goal);
    assert.deepEqual(wordsStart(what, "5", { setAt: 6, setBy: 7 }, 7), alone);
    assert.deepEqual(wordsStart(what, "5", { setAt: 5, setBy: 8 }, 7), alone);
    assert.deepEqual(
      wordsStart(what, "5", { setAt: 5, setBy: null }, null),
      alone,
    );
    assert.deepEqual(wordsStart(" ", SETS_GOAL, null, 7), {
      goal: null,
      message: null,
    });
  });
});

void describe("a goal shown", () => {
  void test("names an issue by its number, and words cut to a line", () => {
    assert.equal(
      goalWords({ repo: "mona/site", number: 12, text: "x" }),
      "mona/site#12",
    );
    assert.equal(goalWords({ text: "Ship\n  it" }), "Ship it");
    assert.equal(goalWords({ text: "y".repeat(100) }).length, 80);
  });

  void test("reads auth's keys: an issue's, and words in quotes", () => {
    assert.deepEqual(goalOfKey("mona/site#12"), {
      repo: "mona/site",
      number: 12,
    });
    assert.deepEqual(goalOfKey('"Ship it"'), { text: "Ship it" });
    assert.equal(goalOfKey("mona/site:issues/next.md"), undefined);
    assert.equal(goalOfKey("nonsense"), undefined);
  });
});
