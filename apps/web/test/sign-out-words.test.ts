// What signing out everywhere does to somebody's codespaces, in words.
import assert from "node:assert/strict";
import { test } from "node:test";
import { startedWords, stopsWords } from "../src/lib/sign-out-words.ts";

void test("the question says how many codespaces stop and the agents there, and nothing with none", () => {
  const cases = [
    [0, 0, undefined],
    [
      1,
      0,
      "Your codespace stops. Its files stay. Once you sign in again, you can start it from Your codespaces.",
    ],
    [
      1,
      1,
      "Your codespace stops, and the agent there can't work until you start it again. Its files stay. Once you sign in again, you can start it from Your codespaces.",
    ],
    [
      3,
      2,
      "Your 3 codespaces stop, and the 2 agents there can't work until you start them again. Their files stay. Once you sign in again, you can start them from Your codespaces.",
    ],
    [
      34,
      null,
      "Your 34 codespaces stop, and agents there can't work until you start them again. Their files stay. Once you sign in again, you can start them from Your codespaces.",
    ],
  ] as const;
  for (const [codespaces, agents, said] of cases)
    assert.equal(stopsWords({ codespaces, more: false, agents }), said);
  assert.match(
    stopsWords({ codespaces: 100, more: true, agents: null }) ?? "",
    /^Your 100\+ codespaces stop, and agents there can't work/,
  );
});

void test("a press that started some of them says how many, and one is named", () => {
  assert.equal(startedWords(1, 1, "harbor"), "harbor is starting.");
  assert.equal(startedWords(3, 3, ""), "3 codespaces are starting.");
  assert.equal(
    startedWords(3, 1, ""),
    "1 of 3 codespaces is starting. The rest are as they were.",
  );
});
