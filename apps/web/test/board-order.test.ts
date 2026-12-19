// The people an issue file names, as one account each (lib/board-order.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountOf,
  assigneeNames,
  markOf,
} from "../src/lib/board-order.ts";

void test("an agent named bare and by its login is one account, called by its name", () => {
  const names = assigneeNames([
    "builder-7",
    "ines/builder-7",
    "@Ines/Builder-7",
    "ada",
    "pat",
  ]);
  assert.equal(names.name("ines/builder-7"), "builder-7");
  assert.equal(names.name("@builder-7"), "builder-7");
  assert.equal(names.name("ada"), "ada");
  assert.deepEqual(names.forms("builder-7"), ["builder-7", "ines/builder-7"]);
  // Only by its login: still called by its name.
  assert.equal(assigneeNames(["ines/scout"]).name("ines/scout"), "scout");
  // Two owners' agents of one name stay apart, each by its login; the bare one stays bare.
  const two = assigneeNames(["ines/bot", "rhea/bot", "bot"]);
  assert.equal(two.name("ines/bot"), "ines/bot");
  assert.equal(two.name("rhea/bot"), "rhea/bot");
  assert.equal(two.name("bot"), "bot");
});

void test("a mark is drawn from the whole login, however the board calls the account", () => {
  const names = assigneeNames([
    "builder-7",
    "ines/builder-7",
    "ines",
    "scout",
    "gone",
  ]);
  const named = (n: string) =>
    n === "ines"
      ? { login: "ines", kind: "user" as const }
      : n === "scout"
        ? { login: "ines/scout", kind: "agent" as const }
        : undefined;
  const mark = (n: string) => markOf(n, accountOf(n, names, named));
  assert.deepEqual(
    mark("builder-7"),
    { name: "ines/builder-7", kind: "agent" },
    "the login a card writes",
  );
  assert.deepEqual(mark("ines"), { name: "ines", kind: "user" });
  assert.deepEqual(
    mark("scout"),
    { name: "ines/scout", kind: "agent" },
    "the directory's, where no card says",
  );
  assert.deepEqual(
    mark("gone"),
    { name: "gone", kind: "unknown" },
    "nobody's: no creature",
  );
});
