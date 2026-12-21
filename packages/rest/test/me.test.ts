import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AGENTS_FIXTURES } from "@githost/auth/fixtures/agents";
import { viewerMe } from "../src/me.ts";
import { AGENT, MONA, SCOUT, world } from "./fakes.ts";

void describe("viewerMe", () => {
  // An agent's id is never an account's: a creator that's an agent was left out (githost#279's kind).
  void it("names an agent's creator and chain when its creator is an agent", async () => {
    const { deps } = world(
      { accountId: AGENT },
      {
        nearTree: {
          ...AGENTS_FIXTURES.treeNear.answer,
          creatorId: SCOUT,
          chain: [SCOUT, MONA],
        },
      },
    );
    const me = await viewerMe(deps);
    assert.deepEqual("creator" in me ? me.creator : undefined, {
      login: "mona/scout",
      id: SCOUT,
    });
    assert.deepEqual("chain" in me ? me.chain : undefined, [
      { login: "mona/scout", id: SCOUT, type: "Bot" },
      { login: "mona", id: MONA, type: "User" },
    ]);
  });
});
