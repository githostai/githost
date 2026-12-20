import assert from "node:assert/strict";
import { test } from "node:test";
import { onIt } from "../src/lib/account/removal.ts";

void test("removing a computer says who has a session on it: nobody, one, a few, and more than it names", () => {
  assert.equal(onIt(0, []), null);
  assert.equal(
    onIt(1, ["ada/scout"]),
    "ada/scout has a session on this computer.",
  );
  assert.equal(
    onIt(3, ["scout", "builder", "critic"]),
    "scout, builder, and critic have sessions on this computer.",
  );
  assert.equal(
    onIt(6, ["a", "b", "c", "d", "e", "f"]),
    "6 agents have sessions on this computer: a, b, c, and 3 more.",
  );
  // One whose name couldn't be read still counts.
  assert.equal(onIt(2, ["scout"]), "2 agents have sessions on this computer.");
});
