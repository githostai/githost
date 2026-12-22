// What a start that has nowhere to go is told (src/runner/pick-refused.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { refused } from "../src/runner/pick-refused.ts";

const none = { picked: false, why: "none" } as const;

void test("an agent with nowhere to start another is told whom to ask, and for what", () => {
  assert.equal(
    refused(none, "mona/child", "mona/lead", null).message,
    "There's nowhere to run mona/child: its owner has no computer, and nobody has chosen githost for it. " +
      "Whoever mona/lead answers to can choose that on mona/lead's page, and the agents mona/lead starts run there too",
  );
});

void test("a person with nowhere to start one is told what to set up", () => {
  assert.match(
    refused(none, "mona/child", "mona", null).message,
    /^There's nowhere to run mona\/child\. Keep a Claude credential .*CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY/,
  );
});
