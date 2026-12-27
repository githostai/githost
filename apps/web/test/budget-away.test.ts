// What taking an agent's budget away and giving it one say (lib/account/budget-away.ts): what happens
// to this agent, with its own figures, and nothing the page can't know.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  changedIt,
  changingIt,
  gatheringSaid,
  setWithout,
  gaveItOne,
  givingItOne,
  takingBack,
  takingItAway,
  tookItAway,
  unspentOf,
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

void test("changed by how much more it may spend: what's left, and what its agents were given stays theirs", () => {
  const says = (left: number, spent: number, gave: number): string =>
    changingIt({ short: "lead", left, spent, gave });
  assert.equal(says(5, 3, 0), "lead has $5.00 left now, and has spent $3.00.");
  assert.equal(
    says(0, 222.2, 4_976),
    "lead has nothing left now, and has spent $222.20. Its agents keep the $4,976 it gave them: change theirs on their own pages.",
  );
});

void test("changed: what it may spend from here, and what a lower one gave back", () => {
  const r = { budget: 6_198.2, left: 1_000, back: 0, resumed: false };
  assert.equal(
    changedIt("ada/lead", r),
    "ada/lead may spend $1,000 more. Its budget is $6,198.20, counting what it has spent or given its agents.",
  );
  assert.equal(
    changedIt("ada/scout", { budget: 10, left: 4, back: 15, resumed: true }),
    "ada/scout may spend $4.00 more. Its budget is $10.00, counting what it has spent or given its agents. $15.00 went back to the budgets it came from. It had run out: it's going on in the same session, with its memory.",
  );
  assert.equal(
    changedIt("ada/lead", { ...r, left: 0 }),
    "ada/lead has nothing left to spend: more has gone since you opened this.",
  );
});

void test("one number for a whole team: what comes back, who goes on, and that more agents than were read may have more", () => {
  const agent = (
    budget: number | null,
    spent: number,
    allotted = 0,
    exhaustedAt: number | null = null,
  ) => ({ budget, spent, allotted, exhaustedAt });
  const team = [
    agent(100, 20, 30),
    agent(30, 5),
    agent(null, 9),
    agent(10, 11, 0, 5),
  ];
  assert.deepEqual(unspentOf(team, false), {
    unspent: 75,
    budgets: 3,
    out: 1,
    more: false,
  });
  const [back, most, out, ends] = takingBack("lead", unspentOf(team, false));
  assert.equal(
    back,
    "Its agents have $75.00 that they haven't spent. That's taken back, and everyone under lead spends from this one budget.",
  );
  assert.match(most ?? "", /^They can spend this much more in all, and then/);
  assert.equal(out, "1 agent that had run out goes on.");
  assert.match(ends ?? "", /doesn't come back/);
  const many = takingBack("lead", unspentOf(team, true)).join(" ");
  assert.match(many, /have at least \$75\.00 /);
  assert.match(many, /At least 1 agent that had run out goes on\./);
  assert.equal(takingBack("lead", unspentOf([], false)).length, 3);
});

void test("while it's under way: how far it has got, and what holds until then", () => {
  const g = { more: 1_000, agents: 40, waiting: 12, kept: 0, silent: [] };
  assert.deepEqual(gatheringSaid("lead", g), {
    now: "28 of 40 agents have given back what they had.",
    rest: "Until all have, each can spend what it could before. Then everyone under lead can spend $1,000 more in all. You can close this page: it goes on without you.",
  });
  assert.equal(
    gatheringSaid("lead", { ...g, waiting: 39 }).now,
    "1 of 40 agents has given back what it had.",
  );
  assert.equal(
    gatheringSaid("lead", { ...g, agents: 0, waiting: 0 }).now,
    "Asking its agents.",
  );
  assert.match(
    gatheringSaid("lead", { ...g, kept: 1, silent: ["ada/scout"] }).rest,
    /It still waits for ada\/scout, and keeps trying by itself\. 1 keeps a budget of its own, on top of that\.$/,
  );
});

void test("set without some of its team's money: how much, whose, and what to do", () => {
  const w = { usd: 4, agents: 1, login: "ada/scout" };
  assert.deepEqual(setWithout("lead", w), {
    now: "Up to $4.00 may be spent on top of this budget.",
    rest: "It was handed to ada/scout, and githost couldn't take it back. To have everyone under lead spend that much less, press Change it… and say a lower number.",
  });
  assert.match(
    setWithout("lead", { ...w, agents: 3 }).rest,
    /^It was handed to 3 of its agents,/,
  );
  assert.match(
    setWithout("lead", { ...w, login: null }).rest,
    /^It was handed to one of its agents,/,
  );
});
