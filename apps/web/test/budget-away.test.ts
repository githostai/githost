// What taking an agent's budget away says (lib/account/budget-away.ts): what it spends from then, and
// where what's left goes.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  takingItAway,
  tookItAway,
  type BudgetToTake,
} from "../src/lib/account/budget-away.ts";

const FROM_MAKER =
  "scout spends from ada/lead's budget from then on, or from the nearest above that has one. If none has, nothing limits what it spends.";
const NO_LIMIT =
  "Nothing limits what scout spends from then on, until it's given a budget again.";
const BACK =
  "What agents gave it, and it hasn't spent or given on, goes back to the budgets it came from.";
const made: BudgetToTake = {
  short: "scout",
  maker: "ada/lead",
  out: false,
  over: 0,
  left: 4,
  funded: [],
};

void test("made by an agent that alone paid for it, what's left goes back", () => {
  assert.equal(takingItAway(made), `${FROM_MAKER} ${BACK}`);
  assert.equal(takingItAway({ ...made, left: 0 }), FROM_MAKER);
});

void test("run out and over, it goes on from the budget above, which takes what it's over by", () => {
  assert.equal(
    takingItAway({ ...made, left: 0, out: true, over: 1.5 }),
    `${FROM_MAKER} It has run out now, so it goes on if there's any left there. The $1.50 it's over by counts there.`,
  );
});

void test("made by a person, nothing limits it, and only agents' money goes back", () => {
  const own: BudgetToTake = { ...made, maker: null };
  assert.equal(takingItAway(own), NO_LIMIT);
  assert.equal(takingItAway({ ...own, funded: [{ by: null }] }), NO_LIMIT);
  assert.equal(
    takingItAway({ ...own, funded: [{ by: null }, { by: "ada/lead" }] }),
    `${NO_LIMIT} ${BACK}`,
  );
  assert.equal(
    takingItAway({ ...own, left: 0, out: true }),
    `${NO_LIMIT} It has run out now, so it goes on at once.`,
  );
});

void test("done, it says what went back and whether it goes on", () => {
  assert.equal(
    tookItAway("ada/scout", { back: 0, resumed: false }),
    "ada/scout's budget is taken away.",
  );
  assert.equal(
    tookItAway("ada/scout", { back: 4, resumed: true }),
    "ada/scout's budget is taken away. $4.00 went back to the budgets it came from. It had run out: it's going on in the same session, with its memory.",
  );
});
