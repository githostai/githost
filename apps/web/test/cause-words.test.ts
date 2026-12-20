// Why an agent stopped, by its newest session moment (lib/account/cause-words.ts momentWords).
import assert from "node:assert/strict";
import { test } from "node:test";
import { causeWords, momentWords } from "../src/lib/account/cause-words.ts";

void test("a stop nobody chose says why in the words its cause has everywhere", () => {
  const words = (moment: "ended" | "failed", why: string) =>
    momentWords({ moment, why } as Parameters<typeof momentWords>[0]);
  assert.equal(words("ended", "budget"), causeWords("budget"));
  assert.equal(words("ended", "runner-lost"), causeWords("machine-lost"));
  assert.equal(words("failed", "start"), causeWords("start-failed"));
  assert.equal(words("failed", "wake-refused"), causeWords("wake-refused"));
  assert.equal(words("failed", "turn"), causeWords("turn-refused"));
});

void test("one that's working, waiting, or stopped by someone says nothing", () => {
  for (const [moment, why] of [
    ["started", null],
    ["waiting", "limit"],
    ["ended", "stopped"],
    ["ended", "retired"],
  ])
    assert.equal(
      momentWords({ moment, why } as Parameters<typeof momentWords>[0]),
      null,
    );
  assert.equal(momentWords(null), null);
});

void test("a failure on the home page says what its agent's page says", () => {
  const failed = (why: "turn" | "start" | "wake-refused", detail: string) =>
    momentWords({ moment: "failed", why, until: null, detail });
  assert.equal(
    failed("turn", "There's no secret for its model that it can use."),
    causeWords("no-key"),
  );
  assert.equal(
    failed(
      "turn",
      "The model refused its last turn, and would refuse it again.",
    ),
    causeWords("turn-refused"),
  );
  assert.equal(
    failed(
      "turn",
      "It hasn't answered since it was last started, though it was tried again.",
    ),
    causeWords("unanswered"),
  );
  assert.equal(
    failed(
      "turn",
      "Every command it ran failed: Claude Code's sandbox can't run on this computer.",
    ),
    causeWords("sandbox-failed"),
  );
  assert.equal(failed("start", "something else"), causeWords("start-failed"));
  assert.equal(
    failed("wake-refused", "something else"),
    causeWords("wake-refused"),
  );
});
