// What taking an agent's budget away and giving it one say (lib/account/budget-away.ts): what happens
// to this agent, with its own figures, and nothing the page can't know.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  gaveItOne,
  givingItOne,
  takingItAway,
  tookItAway,
  type BudgetToTake,
} from "../src/lib/account/budget-away.ts";

/** scribe, which the agent keeper made and paid for. */
const made: BudgetToTake = {
  short: "scribe",
  maker: "keeper",
  out: false,
  over: 0,
  left: 8,
  funded: [],
};
/** keeper, which a person made and funded. */
const own: BudgetToTake = {
  ...made,
  short: "keeper",
  maker: null,
  funded: [{ by: null, part: 8 }],
};
const FROM_MAKER =
  "scribe spends from keeper's budget from then on. If keeper has none, it's the nearest above that has one, and if none has, nothing limits what scribe spends.";
const NO_LIMIT = "Nothing limits what keeper spends from then on.";

void test("one an agent made: whose budget is next, and what goes back", () => {
  assert.equal(
    takingItAway(made),
    `${FROM_MAKER} The $8.00 left of what keeper gave it goes back.`,
  );
  assert.equal(takingItAway({ ...made, left: 0 }), FROM_MAKER);
  assert.equal(
    takingItAway({ ...made, left: 0, out: true, over: 1.5 }),
    `${FROM_MAKER} It has run out now, so it goes on if there's any left there. The $1.50 it's over by counts there.`,
  );
});

void test("one a person made: that nothing limits it comes first", () => {
  assert.equal(takingItAway(own), NO_LIMIT);
  assert.equal(takingItAway({ ...own, funded: [] }), NO_LIMIT);
  assert.equal(
    takingItAway({ ...own, left: 0, out: true, funded: [] }),
    `${NO_LIMIT} It has run out now, so it goes on at once.`,
  );
});

void test("several paid: each agent's part left, and never people's", () => {
  assert.equal(
    takingItAway({
      ...own,
      funded: [
        { by: null, part: 2 },
        { by: "lead", part: 5 },
        { by: "scout", part: 1 },
        { by: "old", part: 0 },
      ],
    }),
    `${NO_LIMIT} The $5.00 left of what lead gave it and $1.00 left of what scout gave it go back.`,
  );
});

void test("taken away: what went back, and whether it goes on", () => {
  assert.equal(
    tookItAway("ada/scout", { back: 0, resumed: false }),
    "ada/scout's budget is taken away.",
  );
  assert.equal(
    tookItAway("ada/scout", { back: 4, resumed: true }),
    "ada/scout's budget is taken away. $4.00 went back to the budgets it came from. It had run out: it's going on in the same session, with its memory.",
  );
});

void test("giving it one: what it spends from now, and what already counts", () => {
  assert.equal(
    givingItOne({ short: "keeper", maker: null, gone: 0 }),
    "The most keeper may spend. Nothing limits it now.",
  );
  assert.equal(
    givingItOne({ short: "scribe", maker: "keeper", gone: 3 }),
    "The most scribe may spend. It spends from this from then on, and no longer from keeper's budget or one above. The $3.00 it has already spent or given to its agents counts, so $3.00 or less leaves it nothing to spend.",
  );
});

void test("given one: what's left, and that a total already used leaves nothing", () => {
  const said = (budget: number, left: number, resumed = false): string =>
    gaveItOne("ada/scout", { budget, left, resumed });
  assert.equal(said(25, 25), "ada/scout has a budget of $25.00.");
  assert.equal(
    said(25, 22),
    "ada/scout has a budget of $25.00. $22.00 of it is left.",
  );
  assert.equal(
    said(3, 0),
    "ada/scout has a budget of $3.00. It has already used all of that, so it has nothing left to spend.",
  );
  assert.equal(
    said(25, 22, true),
    "ada/scout has a budget of $25.00. $22.00 of it is left. It had run out: it's going on in the same session, with its memory.",
  );
});
