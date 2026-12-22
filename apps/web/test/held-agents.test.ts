import { strictEqual } from "node:assert";
import { test } from "node:test";
import {
  goOn,
  whoWentOn,
  heldLine,
  letAgentsWords,
  letGoWords,
  startLetWords,
  startWords,
} from "../src/lib/held-agents.ts";

void test("one held agent is named, several are counted, and none says nothing", () => {
  const one = { count: 1, names: ["ada/scout"] };
  strictEqual(heldLine(one), "scout waits, since you stopped this codespace");
  strictEqual(heldLine(one, "harbor"), "scout waits, since you stopped harbor");
  strictEqual(startWords(one), "Start, and scout goes on");
  strictEqual(startLetWords(one), "Start, and let scout go on");
  strictEqual(letAgentsWords(one), "Let agents work here, and scout goes on");

  const two = { count: 2, names: ["ada/scout", "ada/builder"] };
  strictEqual(heldLine(two), "2 agents wait, since you stopped this codespace");
  strictEqual(startWords(two), "Start, and 2 agents go on");
  strictEqual(letGoWords(one), "Let scout go on");
  strictEqual(letGoWords(two), "Let 2 agents go on");

  const none = { count: 0, names: [] };
  strictEqual(heldLine(none), undefined);
  strictEqual(startWords(none), "Start");
});

void test("one whose name can't be read is still counted", () => {
  strictEqual(
    heldLine({ count: 1, names: [] }),
    "1 agent waits, since you stopped this codespace",
  );
});

void test("who went on is read back out of the line that answers the press", () => {
  const held = { count: 2, names: ["ada/scout", "ada/bell"] };
  strictEqual(whoWentOn(`${goOn(held)} in harbor.`), "2 agents go on");
  strictEqual(
    whoWentOn("Agents may work in harbor now, and scout goes on."),
    "scout goes on",
  );
  // A line that names nobody still answers the press.
  strictEqual(
    whoWentOn("Something else."),
    "The agents you stopped here go on",
  );
});
