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

void test("a press that put back some of them says how many, and one is named", () => {
  assert.equal(backWords(1, 1, "harbor"), "harbor is back as it was.");
  assert.equal(backWords(3, 3, ""), "3 codespaces are back as they were.");
  assert.equal(
    backWords(3, 1, ""),
    "1 of 3 codespaces is back as it was. The rest couldn't be.",
  );
});
