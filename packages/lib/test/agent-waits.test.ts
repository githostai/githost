import assert from "node:assert/strict";
import { test } from "node:test";
import { agentWaits } from "../src/causes.ts";

void test("an agent a comment mentions says why it won't read it, and a retirement is said before anything else (githost#200)", () => {
  const none = { retired: false, revoked: false, stopped: false };
  assert.equal(agentWaits(none), undefined);
  const why = (a: Partial<typeof none>) => agentWaits({ ...none, ...a });
  assert.deepEqual(why({ stopped: true }), {
    why: "stopped",
    words: "is stopped: it reads this when it's started again",
  });
  assert.deepEqual(why({ retired: true, revoked: true, stopped: true }), {
    why: "retired",
    words: "is retired: this goes to whoever it answered to",
  });
  assert.deepEqual(why({ revoked: true, stopped: true }), {
    why: "revoked",
    words: "is revoked: nobody reads this",
  });
});
