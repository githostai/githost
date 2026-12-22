// What signing out everywhere does to somebody's codespaces, in words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { backWords, stopsWords } from "../src/lib/sign-out-words.ts";

void test("the question says how many codespaces stop and the agents there, and nothing with none", () => {
  const cases = [
    [0, 0, undefined],
    [
      1,
      0,
      "Your codespace stops. Its files stay. Once you sign in again, one press on Your codespaces puts it back as it was.",
    ],
    [
      1,
      1,
      "Your codespace stops, and the agent there can't work until you start it again. Its files stay. Once you sign in again, one press on Your codespaces puts it back as it was.",
    ],
    [
      3,
      2,
      "Your 3 codespaces stop, and the 2 agents there can't work until you start them again. Their files stay. Once you sign in again, one press on Your codespaces puts them back as they were.",
    ],
    [
      34,
      null,
      "Your 34 codespaces stop, and agents there can't work until you start them again. Their files stay. Once you sign in again, one press on Your codespaces puts them back as they were.",
    ],
  ] as const;
  for (const [codespaces, agents, said] of cases)
    assert.equal(stopsWords({ codespaces, more: false, agents }), said);
  assert.match(
    stopsWords({ codespaces: 100, more: true, agents: null }) ?? "",
    /^Your 100\+ codespaces stop, and agents there can't work/,
  );
});

void test("a press says which are starting, which stay asleep, and which are still stopping", () => {
  const up = { name: "harbor", up: true };
  const asleep = { name: "harbor", up: false };
  const cases = [
    [1, 1, 0, up, true, "harbor is starting again."],
    [1, 1, 0, asleep, true, "harbor is back, asleep as it was."],
    [1, 0, 1, up, false, "harbor is still stopping. Try again in a moment."],
    [1, 0, 0, up, false, "That codespace is gone already."],
    [
      3,
      3,
      0,
      up,
      true,
      "3 codespaces are back. Those that were running are starting again.",
    ],
    [3, 1, 0, up, true, "1 of 3 codespaces is back."],
    [
      3,
      2,
      1,
      up,
      true,
      "2 of 3 codespaces are back. 1 is still stopping: try again in a moment.",
    ],
    [
      2,
      0,
      2,
      up,
      false,
      "0 of 2 codespaces are back. 2 are still stopping: try again in a moment.",
    ],
  ] as const;
  for (const [asked, done, stopping, one, ok, said] of cases)
    assert.deepEqual(backWords(asked, { done, stopping, asleep: 0 }, one), {
      ok,
      said,
    });
  // At a limit for the month what was up stays asleep (githost#163).
  assert.equal(
    backWords(1, { done: 1, stopping: 0, asleep: 1 }, up).said,
    "harbor is back, asleep. It can start once this month's limit lifts.",
  );
  assert.equal(
    backWords(3, { done: 3, stopping: 0, asleep: 1 }, up).said,
    "3 codespaces are back, asleep. They can start once this month's limit lifts.",
  );
});
