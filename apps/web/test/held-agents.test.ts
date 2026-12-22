import { strictEqual } from "node:assert";
import { test } from "node:test";
import {
  heldLine,
  letAgentsWords,
  startWords,
} from "../src/lib/held-agents.ts";

void test("one held agent is named, several are counted, and none says nothing", () => {
  const one = { count: 1, names: ["ada/scout"] };
  strictEqual(heldLine(one), "scout was in the middle of something");
  strictEqual(startWords(one), "Start, and scout goes on");
  strictEqual(letAgentsWords(one), "Let agents work here, and scout goes on");

  const two = { count: 2, names: ["ada/scout", "ada/builder"] };
  strictEqual(heldLine(two), "2 agents were in the middle of something");
  strictEqual(startWords(two), "Start, and 2 agents go on");

  const none = { count: 0, names: [] };
  strictEqual(heldLine(none), undefined);
  strictEqual(startWords(none), "Start");
});

void test("one whose name can't be read is still counted", () => {
  strictEqual(
    heldLine({ count: 1, names: [] }),
    "1 agent was in the middle of something",
  );
});
