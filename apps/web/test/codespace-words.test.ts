// What a codespace of a person's own is said to be doing, from what its machine and Claude Code there say.
import assert from "node:assert/strict";
import { test } from "node:test";
import { BY_KIND } from "../src/components/states.ts";
import {
  codespaceOffers,
  codespaceStanding,
} from "../src/lib/codespace-words.ts";

void test("an awake one waits for a sign-in, stands by or runs", () => {
  const cases = [
    [false, 0, "sign_in"],
    [false, 2, "sign_in"],
    [true, 0, "standing_by"],
    [true, 2, "running"],
    [null, 0, "running"],
  ] as const;
  for (const [signedIn, agents, standing] of cases)
    assert.equal(
      codespaceStanding({ state: "Available", signedIn, agents }),
      standing,
    );
});

void test("one that isn't awake says only that, and each standing has its words", () => {
  const cases = [
    ["Queued", "queued", "stop"],
    ["Starting", "starting", undefined],
    ["ShuttingDown", "stopping", undefined],
    ["Shutdown", "asleep", "start"],
    ["Failed", "failed", "start"],
  ] as const;
  for (const [state, standing, offers] of cases) {
    assert.equal(
      codespaceStanding({ state, signedIn: false, agents: 1 }),
      standing,
    );
    assert.equal(codespaceOffers(state), offers);
    assert.notEqual(BY_KIND.codespace[standing]?.word, undefined);
  }
  assert.equal(codespaceOffers("Available"), "stop");
});
