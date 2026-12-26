// What taking an agent's budget away and giving it one say (lib/account/budget-away.ts): what happens
// to this agent, with its own figures, and nothing the page can't know.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  changingIt,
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
  next: { whose: "keeper", left: 17 },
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
  next: null,
  funded: [{ by: null, part: 8 }],
};
const FROM_MAKER =
  "Once this budget is gone, scribe spends from keeper's, which has $17.00 left now.";
const NO_LIMIT = "Nothing limits what keeper spends once this budget is gone.";

void test("one an agent made: whose budget is next, and what goes back", () => {
  assert.equal(
    takingItAway(made),
    `${FROM_MAKER} The $8.00 left of what keeper gave it goes back.`,
  );
  assert.equal(takingItAway({ ...made, left: 0 }), FROM_MAKER);
  assert.equal(
    takingItAway({ ...made, left: 0, out: true, over: 1.5 }),
    `${FROM_MAKER} scribe's own budget has run out, so scribe goes on at once. The $1.50 scribe has overspent counts against keeper's budget.`,
  );
});

void test("one an agent made says which of the three is so now: its maker's, one further up, or no limit", () => {
  const nothing = { ...made, left: 0, out: true, over: 1 };
  assert.equal(
    takingItAway({ ...nothing, next: { whose: "lead", left: 0.5 } }),
    "Once this budget is gone, scribe spends from lead's, which has $0.50 left now. The $1.00 scribe has overspent counts against lead's budget.",
  );
  assert.equal(
    takingItAway({ ...nothing, over: 0, next: { whose: "keeper", left: 0 } }),
    "Once this budget is gone, scribe spends from keeper's, which has nothing left now.",
  );
  assert.equal(
    takingItAway({ ...made, left: 0, next: null }),
    "Nothing above scribe has a budget, so nothing limits what scribe spends once this one is gone.",
  );
});

void test("one a person made: that nothing limits it comes first", () => {
  assert.equal(takingItAway(own), NO_LIMIT);
  assert.equal(takingItAway({ ...own, funded: [] }), NO_LIMIT);
  assert.equal(
    takingItAway({ ...own, left: 0, out: true, funded: [] }),
    `${NO_LIMIT} keeper's own budget has run out, so keeper goes on at once.`,
  );
});

void test("several paid: what's left is shared as auth shares it, people's first, then the newest", () => {
  const several: BudgetToTake = {
    ...own,
    left: 8,
    funded: [
      { by: null, part: 2 },
      { by: "lead", part: 5 },
      { by: "scout", part: 1 },
      { by: "old", part: 0 },
    ],
  };
  // Nothing spent: all of each agent's, and never people's.
  assert.equal(
    takingItAway(several),
    `${NO_LIMIT} The $1.00 left of what scout gave it and $5.00 left of what lead gave it go back.`,
  );
  // Spent down to $5: $2 of that is people's, then scout's $1, so $2 of lead's $5.
  assert.equal(
    takingItAway({ ...several, left: 5 }),
    `${NO_LIMIT} The $1.00 left of what scout gave it and $2.00 left of what lead gave it go back.`,
  );
  // Agents' money alone, $12 of $15 spent: what's left is the newest's.
  assert.equal(
    takingItAway({
      ...own,
      left: 3,
      funded: [
        { by: "lead", part: 10 },
        { by: "scout", part: 5 },
      ],
    }),
    `${NO_LIMIT} The $3.00 left of what scout gave it goes back.`,
  );
  // Down to what people gave, or nothing: no agent gets any back.
  assert.equal(takingItAway({ ...several, left: 2 }), NO_LIMIT);
  assert.equal(takingItAway({ ...several, left: 0 }), NO_LIMIT);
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
    givingItOne({ short: "keeper", next: null, gone: 0 }),
    "The most keeper may spend. Nothing limits it now.",
  );
  assert.equal(
    givingItOne({
      short: "scribe",
      next: { whose: "keeper", left: 17 },
      gone: 3,
    }),
    "The most scribe may spend. It spends from this from then on, and no longer from keeper's budget. The $3.00 it has already spent or given to its agents counts, so $3.00 or less leaves it nothing to spend.",
  );
});

void test("given one: what's left, and that a total already used leaves nothing", () => {
  const said = (budget: number, left: number, resumed = false): string =>
    gaveItOne("ada/scout", { budget, left, back: 0, resumed });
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

void test("changed: what's gone counts, what its agents were given stays theirs, and what a lower one gave back", () => {
  const says = (spent: number, gave: number): string =>
    changingIt({ short: "lead", spent, gave });
  assert.equal(says(0, 0), "The most lead may spend.");
  assert.equal(
    says(3, 0),
    "The most lead may spend in all, counting what's gone: $3.00 it spent. At $3.00 or less, it has nothing left to spend.",
  );
  assert.equal(
    says(222.2, 4_976),
    "The most lead may spend in all, counting what's gone: $222.20 it spent and $4,976.00 it gave its agents. At $5,198.20 or less, it has nothing left to spend. Its agents keep what it gave them: change theirs on their own pages.",
  );
  assert.equal(
    gaveItOne("ada/scout", { budget: 10, left: 4, back: 15, resumed: false }),
    "ada/scout has a budget of $10.00. $4.00 of it is left. $15.00 went back to the budgets it came from.",
  );
});
