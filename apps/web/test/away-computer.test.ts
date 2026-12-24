// What an agent's page calls its computer while that's offline (githost#994).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  awayIds,
  awayOf,
  isOffline,
  lostOf,
} from "../src/lib/account/away-computer.ts";

const who = (id: number): string => (id === 7 ? "mona" : "somebody");

void test("a computer auth names is called by its name, and nobody has to be looked up", () => {
  const told = { account: 7, computer: "studio", since: 5 };
  assert.deepEqual(awayOf(told, who), { called: "studio", named: true });
  assert.equal(
    isOffline({ called: "studio", named: true }, "Its"),
    "Its computer, studio, is offline",
  );
  assert.deepEqual(awayIds(told, null), []);
});

void test("one it doesn't name is called by whose it is", () => {
  const told = { account: 7, computer: null, since: 5 };
  assert.deepEqual(awayIds(told), [7]);
  const lost = lostOf({ ...told, movesAt: 900 }, who);
  assert.deepEqual(lost, {
    called: "mona's computer",
    named: false,
    since: 5,
    movesAt: 900,
  });
  assert.equal(
    isOffline({ called: "mona's computer", named: false }, "Its"),
    "mona's computer is offline",
  );
});
