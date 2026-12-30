// The agents the viewer leads directly, on Home (lib/home/led.ts): every owner's as one list, whoever
// spoke last first; each with the goal it has, and why it stopped where it has.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Listing } from "@githost/repo/tenant";
import {
  doneSince,
  goalAnswered,
  goalNamed,
  goalRefs,
  goesOn,
  LED_SHOWN,
  leadWords,
  ledOf,
  leftOf,
  calledOffNow,
  movingOf,
  onceDone,
  saidAbove,
  saidBeforeDone,
  quietSinceAsked,
  saidNotYet,
  stillWithYou,
  toMergeReadable,
  unaskedReadable,
  openedIsDone,
  answeredYet,
  openedReadable,
  TELLS_MS,
  waitsSince,
  wasSentBack,
  withLeft,
  goesOnOnce,
  type LedGoal,
  pushedSinceBack,
} from "../src/lib/home/led.ts";
import { withTheirs } from "../src/lib/home/theirs.ts";
import { conditionOf } from "../src/lib/account/condition.ts";
import type { RefNow } from "../src/lib/status-refs.ts";

const row = (
  accountId: number,
  saidAt: number,
  more: Partial<Listing.Listed> = {},
): Listing.Listed => ({
  accountId,
  login: `a${String(accountId)}`,
  name: "",
  createdAt: 1,
  path: "",
  depth: 0,
  creatorId: 1,
  headId: 1,
  created: 0,
  revokedAt: null,
  retiredAt: null,
  run: {
    state: "running",
    since: 1,
    session: "s",
    resting: null,
    cause: null,
    last: null,
  },
  asks: null,
  wroteBack: null,
  goal: null,
  held: null,
  stop: null,
  incident: null,
  offline: null,
  spend: null,
  choice: { model: null, effort: null, modelsAllowed: null, effortMax: null },
  machine: null,
  status: { id: accountId, text: "on it", issue: null, at: saidAt },
  changedAt: 0,
  saidAt,
  readyForYou: false,
  statusWithheld: false,
  statusElsewhere: false,
  spendWithheld: false,
  unavailable: false,
  goalWithheld: false,
  creatorLeft: false,
  mayCall: false,
  ...more,
});
const one = (more: Partial<Listing.Listed>, viewer: number | null = null) =>
  ledOf(
    [
      {
        agents: [row(1, 5, more)],
        more: false,
        quiet: 0,
        quietIds: [],
        whole: true,
        teams: [],
        away: [],
        finished: [],
        opened: [],
      },
    ],
    null,
    viewer,
  ).agents[0];

const held = (state: Listing.GoalState): Partial<Listing.Listed> => ({
  goal: "geo/orbit#4",
  held: {
    state,
    sentence: "Orders never fail",
    setBy: 1,
    setAt: 1,
    claim: null,
    lastCall: null,
    version: 1,
    idleSince: null,
  },
});

void test("a goal is unread while the session it was given to is still the one running (githost#1130)", () => {
  const { held: goal } = held("working");
  assert.ok(goal != null);
  const unread = (unreadIn?: string) =>
    one({ held: { ...goal, unreadIn } }, 1)?.goal?.unread;
  assert.equal(unread("s"), true);
  assert.equal(unread(), undefined);
  // Started again since: this session began with it.
  assert.equal(unread("before"), undefined);
});

void test("every owner's are one list, whoever spoke last first, and say when there are more", () => {
  const two = ledOf(
    [
      {
        agents: [row(1, 10), row(2, 30)],
        more: false,
        quiet: 0,
        quietIds: [],
        whole: true,
        teams: [],
        away: [],
        finished: [],
        opened: [],
      },
      {
        agents: [row(3, 20, { status: null })],
        more: false,
        quiet: 0,
        quietIds: [],
        whole: true,
        teams: [],
        away: [],
        finished: [],
        opened: [],
      },
    ],
    null,
  );
  assert.deepEqual(
    two.agents.map((a) => [a.agentId, a.said?.text]),
    [
      [2, "on it"],
      [3, undefined],
      [1, "on it"],
    ],
  );
  assert.equal(two.more, false);
  assert.equal(
    ledOf(
      [
        {
          agents: [row(1, 1)],
          more: true,
          quiet: 0,
          quietIds: [],
          whole: true,
          teams: [],
          away: [],
          finished: [],
          opened: [],
        },
      ],
      null,
    ).more,
    true,
  );
  const many = Array.from({ length: LED_SHOWN + 1 }, (_, i) => row(i + 1, i));
  const cut = ledOf(
    [
      {
        agents: many,
        more: false,
        quiet: 0,
        quietIds: [],
        whole: true,
        teams: [],
        away: [],
        finished: [],
        opened: [],
      },
    ],
    null,
  );
  assert.equal(cut.agents.length, LED_SHOWN);
  assert.equal(cut.more, true);
});

void test("one the viewer asked for something has a row however many they lead, and whichever owner's it is (githost#1130)", () => {
  const page = (agents: Listing.Listed[]): Listing.Led => ({
    agents,
    more: false,
    quiet: 0,
    quietIds: [],
    whole: true,
    teams: [],
    away: [],
    finished: [],
    opened: [],
  });
  const at = (n: number, more: Partial<Listing.Listed> = held("working")) =>
    row(n, 100 - n, more);
  const sent = held("working").held;
  assert.ok(sent != null);
  const list = ledOf(
    [
      page([1, 2, 3, 4, 5].map((n) => at(n))),
      page([
        at(6),
        at(7),
        // Sent back, it's among those.
        at(8, {
          held: {
            ...sent,
            lastCall: {
              verdict: "not_yet",
              by: 1,
              at: 5,
              reason: "",
              evidence: [],
            },
          },
        }),
        // Somebody else asked for this one, and this one is done.
        at(9, { held: { ...sent, setBy: 2 } }),
        at(10, held("done")),
      ]),
    ],
    null,
    1,
  );
  const ids = (of: readonly { readonly agentId: number }[]) =>
    of.map((a) => a.agentId);
  assert.deepEqual(ids(list.agents), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(ids(list.asked), [7]);
  assert.deepEqual(ids(list.sentBack), [8]);
});

void test("its goal is the sentence it was set, and whether it's done; a cleared one, or an issue its session is on, is none", () => {
  assert.deepEqual(one(held("working"))?.goal, {
    sentence: "Orders never fail",
    setAt: 1,
    state: "open",
    shows: [],
    doneBy: null,
    askedAt: 1,
  });
  assert.equal(one(held("says_done"))?.goal?.state, "says_done");
  assert.equal(one(held("done"))?.goal?.state, "done");
  assert.equal(one(held("cleared"))?.goal, null);
  assert.equal(one({ goal: "geo/orbit#4" })?.goal, null);
});

void test("a goal that's only an issue is said by the issue's title, where the reader may see it (githost#157)", () => {
  const goal = (sentence: string) => {
    const a = one(held("working"));
    assert.ok(a !== undefined);
    return {
      ...a,
      goal: {
        sentence,
        setAt: 1,
        state: "open" as const,
        shows: [],
        doneBy: null,
      },
    };
  };
  const a = goal("mona/bakery#1");
  assert.deepEqual(goalRefs([a, goal("Mend #2")]), [
    { repo: "mona/bakery", number: 1 },
  ]);
  const now = {
    repo: "mona/bakery",
    title: "This week's breads, to print",
    isPull: false,
    state: "open" as const,
  };
  const said = (to: typeof now | null) =>
    goalNamed(a, new Map([["mona/bakery#1", to]])).goal?.sentence;
  assert.equal(said(now), "This week's breads, to print");
  assert.equal(said(null), "mona/bakery#1");
  // Its issue is where the job leads, for whoever may read it (githost#1087).
  const on = (to: typeof now | null) =>
    goalNamed(a, new Map([["mona/bakery#1", to]])).goal?.on;
  assert.deepEqual(on(now), { repo: "mona/bakery", number: 1 });
  assert.equal(on(null), undefined);
});

void test("a merge that made its goal done is said, to whoever merged it alone (githost#1038)", () => {
  const done = held("done");
  const agent = (by: number, pull = true) =>
    ledOf(
      [
        {
          agents: [
            row(1, 5, {
              ...done,
              mayCall: true,
              held: {
                ...done.held!,
                lastCall: {
                  verdict: "done",
                  by,
                  at: 9,
                  reason: "Merged geo/orbit#12.",
                  evidence: [],
                  ...(pull ? { pull: { repo: "geo/orbit", number: 12 } } : {}),
                },
              },
            }),
          ],
          more: false,
          quiet: 0,
          quietIds: [],
          whole: true,
          teams: [],
          away: [],
          finished: [],
          opened: [],
        },
      ],
      "mara",
      1,
    ).agents[0]!;
  const a = agent(1);
  assert.deepEqual(goalRefs([a]), [{ repo: "geo/orbit", number: 12 }]);
  const read = {
    repo: "geo/orbit",
    title: "Retry a lost order",
    isPull: true,
    state: "closed" as const,
  };
  const title = (to: typeof read | null) =>
    goalNamed(a, new Map([["geo/orbit#12", to]])).goal?.merged?.title;
  assert.equal(title(read), "Retry a lost order");
  assert.equal(title(null), null);
  assert.equal(agent(2).goal?.merged, undefined);
  assert.equal(agent(1, false).goal?.merged, undefined);
  // Whoever merged it, that it's done is known, and what it leaves is for whoever set the goal too (githost#1084).
  assert.deepEqual(agent(2).goal?.doneBy, {
    repo: "geo/orbit",
    number: 12,
    at: 9,
    yours: true,
  });
  assert.equal(agent(1, false).goal?.doneBy, null);
});

/** Its budget, spent since 4. */
const BROKE = { spent: 5, budget: 5, allotted: 0, exhaustedAt: 4 };

void test("one running between turns is at rest, as an asleep one is, since its turn ended (githost#470)", () => {
  const at = (more: Partial<Listing.Listed>) =>
    conditionOf(row(1, 5, more), null);
  assert.equal(at({}).state, "running");
  assert.deepEqual(
    at({
      run: {
        state: "running",
        since: 1,
        session: "s",
        resting: 7,
        cause: null,
        last: null,
      },
    }),
    {
      state: "asleep",
      label: null,
      why: null,
      chosen: false,
      since: 7,
      session: "s",
    },
  );
  // Out of budget says so, whatever its turn.
  assert.equal(
    at({
      run: {
        state: "running",
        since: 1,
        session: "s",
        resting: 7,
        cause: null,
        last: null,
      },
      asks: null,
      wroteBack: null,
      spend: BROKE,
    }).state,
    "exhausted",
  );
});

void test("one waiting for a place says so, not working, since it began to wait; out of budget comes first (githost#452)", () => {
  const waits = (state: "starting" | "asleep" | "running") => ({
    run: {
      state,
      since: 1,
      session: "s",
      resting: null,
      cause: null,
      last: null,
    },
    machine: {
      size: "standard-1" as const,
      state: "Queued" as const,
      since: 6,
      idleMinutes: null,
      repoId: null,
      mayOpen: false,
    },
  });
  const at = (more: Partial<Listing.Listed>) =>
    conditionOf(row(1, 5, more), null);
  for (const state of ["starting", "asleep"] as const) {
    assert.equal(at(waits(state)).state, "waiting");
    assert.equal(at(waits(state)).since, 6);
  }
  assert.equal(at(waits("running")).state, "running");
  assert.equal(at({ ...waits("starting"), spend: BROKE }).state, "exhausted");
});

void test("one that stopped says why, and whether someone chose it; one at work or not getting messages doesn't", () => {
  assert.equal(one({})?.stopped, null);
  assert.equal(
    one({
      run: {
        state: "unheard",
        since: 1,
        session: "s",
        resting: null,
        cause: null,
        last: null,
      },
    })?.stopped,
    null,
  );
  assert.deepEqual(
    one({ stop: { at: 3, by: "ines", why: "on hold" } })?.stopped,
    {
      why: "by ines: on hold",
      chosen: true,
      since: 3,
      until: null,
      act: null,
      budget: null,
      // Its session is still running.
      ending: true,
    },
  );
  const ending = (state: Listing.RunState) =>
    one({
      stop: { at: 3, by: "ines", why: "" },
      run: {
        state,
        since: 1,
        session: "s",
        resting: null,
        cause: null,
        last: null,
      },
    })?.stopped?.ending;
  assert.equal(ending("stopping"), true);
  assert.equal(ending("ended"), undefined);
  assert.equal(ending("none"), undefined);
  assert.deepEqual(one({ spend: BROKE })?.stopped, {
    why: "its budget is spent",
    chosen: false,
    since: 4,
    until: null,
    act: "fund",
    budget: 5,
  });
  // Out of Claude usage, it goes on by itself: when is what its person wants to know (githost#470).
  assert.deepEqual(
    one({
      incident: { cause: "limit", about: "account:1", since: 4, until: 90 },
    })?.stopped,
    {
      why: "out of Claude usage",
      chosen: false,
      since: 4,
      until: 90,
      act: null,
      budget: null,
    },
  );
});

void test("one the viewer isn't told about says only that it isn't available", () => {
  const seen = conditionOf(row(1, 5, { unavailable: true }), null);
  assert.deepEqual(seen, {
    state: "unavailable",
    label: null,
    why: null,
    chosen: false,
    since: null,
    session: null,
  });
  assert.equal(one({ unavailable: true })?.stopped, null);
});

void test("an agent's words on Home are their first paragraph, never cut where they lead into a list", () => {
  assert.equal(
    leadWords("Three of five done.\n\nThe other two wait on a review."),
    "Three of five done.",
  );
  assert.equal(
    leadWords(
      "Done with the read. Here's what's left:\n\n- the docs\n- the test",
    ),
    "Done with the read.",
  );
  // Nothing before the colon to stand on its own: as written.
  assert.equal(
    leadWords("Before and after:\n\n```\n1,204\n96\n```"),
    "Before and after:",
  );
  assert.equal(
    leadWords("  One line, and no more.  "),
    "One line, and no more.",
  );
});

void test("those waiting for the viewer's answer come first, the longest waiting first, and nobody else's question moves a row (githost#653)", () => {
  const led = ledOf(
    [
      {
        agents: [
          row(1, 50),
          row(2, 10, {
            asks: {
              account: 7,
              at: 30,
              on: "message",
              repoId: null,
              thing: null,
              machine: null,
              machineName: null,
            },
          }),
          row(3, 20, {
            asks: {
              account: 7,
              at: 20,
              on: "message",
              repoId: null,
              thing: null,
              machine: null,
              machineName: null,
            },
          }),
          row(4, 40, {
            asks: {
              account: 8,
              at: 5,
              on: "message",
              repoId: null,
              thing: null,
              machine: null,
              machineName: null,
            },
          }),
        ],
        more: false,
        quiet: 0,
        quietIds: [],
        whole: true,
        teams: [],
        away: [],
        finished: [],
        opened: [],
      },
    ],
    null,
    7,
  );
  assert.deepEqual(
    led.agents.map((a) => [a.agentId, a.asksYou]),
    [
      [3, 20],
      [2, 30],
      [1, null],
      [4, null],
    ],
  );
});

void test("one waiting for the viewer carries what it waits for, its machine's names too; anyone else's held start is said and isn't work, and nobody else's question is (githost#157, #763)", () => {
  const ask = (account: number) => ({
    account,
    at: 30,
    on: "codespace",
    repoId: null,
    thing: "sign-in",
    machine: "fuzzy-garden-7x9",
    machineName: "garden",
  });
  const led = ledOf(
    [
      {
        agents: [
          row(1, 10, { asks: ask(7) }),
          row(2, 20, {
            run: { ...row(2, 20).run, state: "starting" },
            asks: {
              ...ask(8),
              on: "computer",
              thing: "offline",
              machine: "laptop",
              machineName: "laptop",
            },
          }),
          row(3, 5, {
            asks: {
              ...ask(8),
              on: "message",
              thing: null,
              machine: null,
              machineName: null,
            },
          }),
        ],
        more: false,
        quiet: 0,
        quietIds: [],
        whole: true,
        teams: [],
        away: [],
        finished: [],
        opened: [],
      },
    ],
    null,
    7,
  );
  assert.deepEqual(
    led.agents.map((a) => [a.agentId, a.ask]),
    [
      [
        1,
        {
          id: 7,
          since: 30,
          on: "codespace",
          repoId: null,
          thing: "sign-in",
          machine: { name: "fuzzy-garden-7x9", displayName: "garden" },
        },
      ],
      [3, null],
      [
        2,
        {
          id: 8,
          since: 30,
          on: "computer",
          repoId: null,
          thing: "offline",
          machine: { name: "laptop", displayName: "laptop" },
        },
      ],
    ],
  );
  assert.deepEqual(
    led.agents.slice(1).map((a) => [a.asksYou, a.working]),
    [
      [null, true],
      [null, false],
    ],
  );
});

void test("one that says its goal is done waits for whoever may say so, as one that asked does (githost#388)", () => {
  const done = held("says_done");
  const claimed: Partial<Listing.Listed> = {
    held: { ...done.held!, claim: { at: 7, evidence: [] } },
  };
  assert.equal(one({ ...claimed, mayCall: true })?.saysDone, 7);
  assert.equal(one(claimed)?.saysDone, null);
  assert.equal(one({ ...held("done"), mayCall: true })?.saysDone, null);
  // First, by how long each has waited, before one at work that spoke since.
  const list = ledOf(
    [
      {
        agents: [
          row(1, 90),
          row(2, 10, { ...claimed, mayCall: true }),
          row(3, 20, {
            run: { ...row(3, 1).run, state: "asleep" },
            asks: {
              account: 1,
              at: 5,
              on: "message",
              repoId: null,
              thing: null,
              machine: null,
              machineName: null,
            },
          }),
        ],
        more: false,
        quiet: 0,
        quietIds: [],
        whole: true,
        teams: [],
        away: [],
        finished: [],
        opened: [],
      },
    ],
    null,
    1,
  ).agents;
  assert.deepEqual(
    list.map((a) => [a.agentId, waitsSince(a)]),
    [
      [3, 5],
      [2, 7],
      [1, null],
    ],
  );
});

void test("one githost has never started is told apart from one that's only quiet", () => {
  const never: Partial<Listing.Listed> = {
    run: {
      state: "none",
      since: null,
      session: null,
      resting: null,
      cause: null,
      last: null,
    },
    status: null,
  };
  const unstarted = (more: Partial<Listing.Listed>) =>
    one({ ...never, ...more })?.unstarted;
  assert.equal(unstarted({}), true);
  // Funded when it was made: nothing is spent.
  const spend = {
    spent: 0,
    budget: 20_000_000,
    allotted: 0,
    exhaustedAt: null,
  };
  assert.equal(unstarted({ spend }), true);
  // Told what to do and waiting for a sign-in to Claude, it hasn't started either (githost#388).
  assert.equal(unstarted({ ...held("working"), goal: null }), true);
  // Its home knows that a start of its waits for a way to run, so nothing has to be guessed (githost#1194).
  const trying = { cause: "no-way-to-run", since: 5, until: null } as const;
  assert.equal(one({ ...never, trying })?.noWay, true);
  assert.equal(one({ ...never })?.noWay, false);
  // It ran, spoke, spent or stopped on its goal; or the reader isn't told whether it did.
  assert.equal(unstarted({ spend: { ...spend, spent: 1 } }), false);
  assert.equal(unstarted({ ...held("idle"), goal: null }), false);
  assert.equal(unstarted({ ...held("says_done"), goal: null }), false);
  assert.equal(unstarted({ ...held("done"), goal: null }), false);
  assert.equal(unstarted({ statusWithheld: true }), false);
  assert.equal(one({})?.unstarted, false);
  assert.equal(one({ ...never, status: row(1, 5).status })?.unstarted, false);
});

void test("one that asked and goes on comes after those that have stopped for the answer, and before those that asked nothing (githost#157)", () => {
  const asks = (at: number, on = "mention"): Listing.Listed["asks"] => ({
    account: 7,
    at,
    on,
    repoId: 1,
    thing: "issue/1",
    machine: null,
    machineName: null,
  });
  const run = (over: Partial<Listing.Run>): Listing.Run => ({
    ...row(1, 1).run,
    ...over,
  });
  const { agents } = ledOf(
    [
      {
        agents: [
          row(1, 90),
          row(2, 50, { asks: asks(10) }),
          row(3, 50, { asks: asks(20), run: run({ resting: 30 }) }),
          row(4, 50, { asks: asks(30), run: run({ state: "asleep" }) }),
          // Its question is open in its session, so its turn has stopped in the middle.
          row(5, 50, { asks: asks(40, "session") }),
        ],
        more: false,
        quiet: 0,
        quietIds: [],
        whole: true,
        teams: [],
        away: [],
        finished: [],
        opened: [],
      },
    ],
    "ada",
    7,
  );
  assert.deepEqual(
    agents.map((a) => [a.agentId, goesOn(a)]),
    [
      [3, false],
      [4, false],
      [5, false],
      [2, true],
      [1, false],
    ],
  );
});

void test("one waiting for its computer isn't stopped, and Home asks nobody to do anything (githost#944)", () => {
  const away = { offline: { account: 1, computer: "laptop", since: 7 } };
  const c = conditionOf(row(1, 5, away), null);
  assert.equal(c.state, "away");
  assert.equal(
    c.why,
    "its computer, laptop, is offline, and it goes on when laptop is back",
  );
  assert.equal(c.since, 7);
  const theirs = { offline: { account: 8, computer: null, since: 7 } };
  assert.equal(
    conditionOf(row(1, 5, theirs), null).why,
    "its computer is offline, and it goes on when that's back",
  );
  assert.equal(one(away)?.stopped, null);
});

void test("one that runs on githost's own machine is known from its row, so nobody is sent looking for a computer (githost#1089)", () => {
  const machine = {
    size: "standard-1",
    state: "Shutdown",
    since: 7,
    idleMinutes: null,
    repoId: null,
    mayOpen: true,
  } as const;
  assert.equal(one({ machine })?.onGithost, true);
  assert.equal(one({ machine: null })?.onGithost, false);
});

void test("the agents of one computer that's been gone a day are one line, the longest gone first (githost#944)", () => {
  const away = (
    accountId: number,
    computer: string | null,
    since: number,
    account = 1,
  ) => ({ accountId, account, computer, since });
  const page = (of: ReturnType<typeof away>[]) => ({
    agents: [],
    more: false,
    quiet: 0,
    quietIds: [],
    whole: true,
    teams: [],
    away: of,
    finished: [],
    opened: [],
  });
  assert.deepEqual(
    ledOf(
      [
        page([away(1, "laptop", 70), away(2, "studio", 40)]),
        page([away(3, "laptop", 60)]),
      ],
      null,
    ).away,
    [
      { name: "studio", of: 1, since: 40, agents: [2] },
      { name: "laptop", of: 1, since: 60, agents: [1, 3] },
    ],
  );
  // One that asked the reader something, or was stopped, doesn't go on when its computer is back.
  const asks = {
    account: 7,
    at: 30,
    on: "message",
    repoId: null,
    thing: null,
    machine: null,
    machineName: null,
  } as const;
  const kept = ledOf(
    [
      {
        ...page([away(1, "laptop", 70), away(2, "laptop", 60)]),
        agents: [row(1, 5, { asks }), row(2, 4)],
      },
    ],
    null,
    asks.account,
  ).away;
  assert.deepEqual(kept, [{ name: "laptop", of: 1, since: 60, agents: [2] }]);
  // Two people's computers whose names aren't the reader's to know are two lines, each by whose it is (githost#994).
  assert.deepEqual(
    ledOf([page([away(1, null, 40, 8), away(2, null, 50, 9)])], null).away,
    [
      { name: null, of: 8, since: 40, agents: [1] },
      { name: null, of: 9, since: 50, agents: [2] },
    ],
  );
});

void test("one that has said nothing says what it opened, where the viewer reads it", () => {
  const opened = {
    accountId: 1,
    repoId: 7,
    number: 2,
    kind: "pull" as const,
    title: "Show the tides in meters",
    at: 4,
  };
  const [a] = ledOf(
    [
      {
        agents: [row(1, 5, { status: null })],
        more: false,
        quiet: 0,
        quietIds: [],
        whole: true,
        teams: [],
        away: [],
        finished: [],
        opened: [opened],
      },
    ],
    null,
  ).agents;
  assert.equal(a?.said, null);
  assert.equal(a.unstarted, false);
  const names = new Map([[7, "sam/tide-times"]]);
  const read = openedReadable(a.opened, names, new Map());
  assert.equal(read?.repo, "sam/tide-times");
  assert.equal(read.title, "Show the tides in meters");
  assert.equal(read.over, undefined);
  assert.equal(openedReadable(a.opened, new Map(), new Map()), null);
  // Closed since, it says so: nobody need wonder whether it's still worked on (githost#1089).
  const closed: RefNow = {
    repo: "sam/tide-times",
    title: "Show the tides in meters",
    isPull: false,
    state: "closed",
    closedAt: 9,
  };
  assert.deepEqual(
    openedReadable(
      a.opened,
      names,
      new Map([[`sam/tide-times#${String(read.number)}`, closed]]),
    )?.over,
    { at: 9, merged: false },
  );
});

void test("one the viewer wrote back to says what comes of it until it's in a turn, by its own record as by their Inbox (githost#1089)", () => {
  // As the agent's own record has it, which can't say whether it was an answer: what Home reads once a few seconds are past.
  const wroteBack = { id: 1, at: 5 };
  const between = {
    wroteBack,
    stopped: null,
    inTurn: false,
    offline: null,
    goal: null,
  };
  assert.equal(answeredYet(between, 1, 6), "soon");
  assert.equal(answeredYet(between, 1, 6 + 10 * 60_000), "late");
  assert.equal(
    answeredYet({ ...between, offline: { computer: "cedar" } }, 1, 6),
    "offline",
  );
  assert.equal(answeredYet({ ...between, inTurn: true }, 1, 6), null);
  // Somebody else's words, a question closed without an answer, or nothing said to it.
  assert.equal(answeredYet(between, 2, 6), null);
  assert.equal(
    answeredYet(
      { ...between, wroteBack: { ...wroteBack, answered: false } },
      1,
      6,
    ),
    null,
  );
  assert.equal(answeredYet({ ...between, wroteBack: null }, 1, 6), null);
});

void test("one the viewer sent back says what comes of that until it has read it (githost#1114)", () => {
  const back = (
    read: { at: number | null } | undefined,
    state: "open" | "says_done" = "open",
  ) => ({
    wroteBack: null,
    stopped: null,
    inTurn: false,
    offline: null,
    goal: {
      sentence: "Put the opening hours on the boats page",
      setAt: 1,
      state,
      shows: [],
      askedAt: 5,
      doneBy: null,
      notYet: { at: 5, on: null, reason: "The rule is gone", read },
    },
  });
  assert.equal(answeredYet(back({ at: null }), 1, 6), "soon");
  assert.equal(answeredYet(back({ at: null }), 1, 6 + 10 * 60_000), "late");
  assert.equal(
    answeredYet(
      { ...back({ at: null }), offline: { computer: "cedar" } },
      1,
      6,
    ),
    "offline",
  );
  // Read, at work on it, said to be done again, or nobody can say.
  assert.equal(answeredYet(back({ at: 5 }), 1, 6), null);
  assert.equal(
    answeredYet({ ...back({ at: null }), inTurn: true }, 1, 6),
    null,
  );
  assert.equal(answeredYet(back({ at: null }, "says_done"), 1, 6), null);
  // Its session has ended, and a Not yet starts none.
  assert.equal(
    answeredYet({ ...back({ at: null }), noSession: true }, 1, 6),
    null,
  );
  assert.equal(answeredYet(back(undefined), 1, 6), null);
});

void test("one that isn't at work says so, and since when: its status is from before that (githost#157)", () => {
  const now = 10 * 60_000;
  const at = (
    run: Partial<Listing.Listed["run"]>,
    more: Partial<Listing.Listed> = {},
  ) => {
    const a = row(1, 5, more);
    const page = {
      agents: [{ ...a, run: { ...a.run, ...run } }],
      more: false,
      quiet: 0,
      quietIds: [],
      whole: true,
      teams: [],
      away: [],
      finished: [],
      opened: [],
    };
    return ledOf([page], "ada", 1, LED_SHOWN, now).agents[0]?.rests;
  };
  assert.equal(at({}), null);
  const rests = {
    words: "Resting",
    since: 60_000,
    happened: false,
    forReader: false,
    ended: true,
    wrote: null,
    itsWords: null,
    word: null,
  };
  assert.deepEqual(at({ resting: 60_000 }), rests);
  assert.deepEqual(at({ state: "asleep", since: 60_000 }), rests);
  assert.deepEqual(at({ state: "none", since: 60_000, last: "s" }), {
    words: "Session ended",
    since: 60_000,
    happened: true,
    forReader: false,
    ended: true,
    wrote: null,
    itsWords: null,
    word: null,
  });
  // Never started by githost, it may be at work with a token of its own.
  assert.equal(at({ state: "none", since: null, last: null }), null);
  // Started, and waiting for its turn among those running at once.
  const machine = {
    size: "standard-1",
    state: "Queued",
    since: 60_000,
    idleMinutes: null,
    repoId: null,
    mayOpen: true,
  } as const;
  assert.deepEqual(at({ state: "starting" }, { machine }), {
    words: "Waiting for a place to run",
    since: 60_000,
    happened: false,
    forReader: false,
    ended: false,
    wrote: null,
    itsWords: null,
    word: null,
  });
  assert.equal(
    at({ state: "starting" }, { machine: { ...machine, state: "Starting" } }),
    null,
  );
});

void test("one that waited for the reader's review only rests once nothing of its waits for them (githost#981)", () => {
  const waits = (who: number) => {
    const a = row(1, 5);
    const rests = { on: ["review"], until: null, started: null, who };
    return ledOf(
      [
        {
          agents: [{ ...a, run: { ...a.run, resting: 60_000, rests } }],
          more: false,
          quiet: 0,
          quietIds: [],
          whole: true,
          teams: [],
          away: [],
          finished: [],
          opened: [],
        },
      ],
      "ada",
      1,
      LED_SHOWN,
      600_000,
    ).agents.map((x) => [x.rests?.words, onceDone(x).rests?.words]);
  };
  assert.deepEqual(waits(1), [["Waiting for you", "Resting"]]);
  assert.deepEqual(waits(2), [["Waiting", "Waiting"]]);
});

void test("one that wrote to the reader and ended its turn with its goal open says so, and never that it waits (githost#1041)", () => {
  const said = (
    over: Partial<NonNullable<Listing.Listed["run"]["rests"]>>,
    state: "working" | "done" | null = "working",
    wroteYou?: Listing.Listed["wroteYou"],
  ) => {
    const a = { ...row(1, 5), wroteYou };
    const goal = state === null ? {} : held(state);
    const rests = { on: ["message"], until: null, started: null, who: 1 };
    const run = { ...a.run, resting: 60_000, rests: { ...rests, ...over } };
    const [it] = ledOf(
      [
        {
          agents: [{ ...a, ...goal, run }],
          more: false,
          quiet: 0,
          quietIds: [],
          whole: true,
          teams: [],
          away: [],
          finished: [],
          opened: [],
        },
      ],
      "ada",
      1,
      LED_SHOWN,
      600_000,
    ).agents;
    return it === undefined ? null : onceDone(it).rests;
  };
  const wrote = "Wrote to you before it stopped";
  assert.deepEqual(
    [said({})?.words, said({})?.wrote, said({})?.forReader],
    [wrote, "message", false],
  );
  // In a comment, its page leads there.
  const named = said({ on: ["mention"] });
  assert.deepEqual([named?.words, named?.wrote], [wrote, "comment"]);
  // Asked for their review too, it waits for them, and has that row alone (githost#1129).
  const review = said({ on: ["mention", "review"] });
  assert.deepEqual([review?.words, review?.wrote], ["Resting", null]);
  // Only while nothing else would wake it: a build it watches, or a command it left running, may.
  assert.equal(said({})?.untilThem, true);
  assert.equal(said({ on: ["mention", "message"] })?.untilThem, true);
  const watches = said({ on: ["mention", "watch"] });
  assert.deepEqual(
    [watches?.wrote, watches?.untilThem],
    ["comment", undefined],
  );
  // To somebody else, with a time it wakes at, or with no goal to be held to: only how it stands.
  assert.equal(said({ who: 2 })?.words, "Waiting");
  assert.equal(said({ until: 900_000 })?.wrote, null);
  assert.equal(said({}, null)?.words, "Resting");
  // Its own words tell best whether it needs them (githost#1129): on one line, without their name, and cut where they were.
  const words = (text: string, cut = false) =>
    said({}, "working", { text, cut, at: 50_000, on: null })?.itsWords;
  assert.deepEqual(words("@ada The page is ready.\n\n1. Pick a host"), {
    text: "The page is ready. Pick a host",
    at: 50_000,
    on: null,
  });
  assert.equal(words("@ada pick a host and", true)?.text, "Pick a host and…");
  assert.equal(words("  "), null);
  assert.equal(said({})?.itsWords, null);
});

void test("one that wrote to the reader and rests is left with them, unless agents it started work (githost#1129)", () => {
  const rests = {
    words: "",
    since: 1,
    happened: true,
    forReader: false,
    ended: true,
    wrote: "comment" as const,
    itsWords: null,
    untilThem: true as const,
    word: null,
  };
  const of = (over: Partial<Parameters<typeof stillWithYou>[0]>) =>
    stillWithYou({
      rests,
      stopped: null,
      team: null,
      left: null,
      goal: null,
      ...over,
    });
  assert.equal(of({}), true);
  assert.equal(of({ team: "still" }), true);
  assert.equal(of({ team: "working" }), false);
  assert.equal(of({ team: "unknown" }), false);
  assert.equal(of({ rests: { ...rests, wrote: null } }), false);
  assert.equal(of({ rests: { ...rests, untilThem: undefined } }), false);
});

void test("one that wrote to the reader and stopped comes before those at work, after one that waits for them (githost#1041)", () => {
  const run = row(1, 5).run;
  const rests = { on: ["message"], until: null, started: null, who: 1 };
  const agents = [
    row(1, 90, { run: { ...run, state: "running", resting: null } }),
    row(2, 5, { ...held("working"), run: { ...run, resting: 60_000, rests } }),
    row(3, 1, { ...held("says_done"), mayCall: true }),
  ];
  const page = {
    agents,
    more: false,
    quiet: 0,
    quietIds: [],
    whole: true,
    teams: [],
    away: [],
    finished: [],
    opened: [],
  };
  assert.deepEqual(
    ledOf([page], "ada", 1, LED_SHOWN, 600_000).agents.map((a) => a.agentId),
    [3, 2, 1],
  );
});

void test("how many work is counted of those that don't wait for the viewer, and not where one can't be told (githost#157)", () => {
  const run = (over: Partial<Listing.Listed["run"]>) => ({
    run: { ...row(1, 5).run, ...over },
  });
  const count = (...rows: Partial<Listing.Listed>[]) => {
    const agents = rows.map((r, i) => row(i + 2, 5, r));
    const page = {
      agents,
      more: false,
      quiet: 0,
      quietIds: [],
      whole: true,
      teams: [],
      away: [],
      finished: [],
      opened: [],
    };
    return movingOf(ledOf([page], "ada", 1, LED_SHOWN, 10 * 60_000).agents);
  };
  const waits = {
    asks: {
      account: 1,
      at: 5,
      on: "message",
      repoId: null,
      thing: null,
      machine: null,
      machineName: null,
    },
  } satisfies Partial<Listing.Listed>;
  assert.deepEqual(
    count(
      {},
      run({ resting: 60_000 }),
      run({ state: "asleep", since: 90_000 }),
      {
        ...waits,
        ...run({ resting: 99_000 }),
      },
    ),
    { working: 1, not: 2, last: 90_000, only: null, team: null },
  );
  assert.equal(count({}, run({ state: "none", since: null })), undefined);
});

void test("a start called off before it began isn't an agent that stopped, and is said at once where they pressed (githost#1156)", () => {
  const page = {
    agents: [row(2, 5), row(3, 5)],
    more: false,
    quiet: 0,
    quietIds: [],
    whole: true,
    teams: [],
    away: [],
    finished: [],
    opened: [],
  };
  const [one, two] = ledOf([page], "ada", 1, LED_SHOWN, 600_000).agents.map(
    (a) => ({ ...a, inTurn: false }),
  );
  assert.ok(one !== undefined && two !== undefined);
  const off = calledOffNow(one, 70_000);
  assert.equal(off.rests?.words, "Called off before it began");
  assert.equal(off.rests.ended, false);
  assert.equal(off.working, false);
  const both = movingOf([off, calledOffNow(two, 80_000)]);
  assert.equal(both?.not, 2);
  assert.equal(both.last, null);
  // Nobody called it off, it has begun, or it was given something since.
  assert.equal(calledOffNow(one, null), one);
  const begun = { ...one, inTurn: true };
  assert.equal(calledOffNow(begun, 70_000), begun);
});

void test("what an old status waits for is said to be done, once it is (githost#157)", () => {
  const said = {
    text: "#2 and #3 wait for c9r to merge. #1 was the first.",
    at: 100,
    issue: { repo: "ada/tides", number: 9 },
  } as Parameters<typeof doneSince>[0];
  const pull = (closedAt: number | undefined, state: "open" | "merged") => ({
    repo: "ada/tides",
    title: "A page of tides",
    isPull: true,
    state,
    closedAt,
  });
  const links = new Map<string, RefNow>([
    ["ada/tides#1", pull(50, "merged")],
    ["ada/tides#2", pull(150, "merged")],
    ["ada/tides#3", pull(undefined, "open")],
    [
      "ada/tides#9",
      { ...pull(200, "merged"), isPull: false, state: "closed" as const },
    ],
  ]);
  assert.deepEqual(
    doneSince(said, links).map((d) => [d.number, d.merged, d.at]),
    [
      [9, false, 200],
      [2, true, 150],
    ],
  );
  assert.deepEqual(doneSince(null, links), []);
});

void test("the row of a lead whose helpers work doesn't say that it left off (githost#1164)", () => {
  const lead = row(1, 9);
  const goal = held("idle").held;
  assert.ok(goal != null);
  const atRest = {
    ...lead,
    held: { ...goal, idleSince: 60_000 },
    run: { ...lead.run, resting: 60_000 },
  };
  const words = (working?: boolean, setBy = 1) =>
    ledOf(
      [
        {
          agents: [{ ...atRest, held: { ...atRest.held, setBy } }],
          more: false,
          quiet: 0,
          quietIds: [],
          whole: true,
          teams: working === undefined ? [] : [{ accountId: 1, working }],
          away: [],
          finished: [],
          opened: [],
        },
      ],
      "ada",
      1,
      LED_SHOWN,
      10 * 60_000,
    ).agents[0]?.rests?.words;
  assert.equal(words(), "Waits for you to check: it stopped");
  assert.equal(words(false), "Waits for you to check: it stopped");
  assert.equal(words(true), "Stopped for now");
  // Somebody else's to say whether it's done (githost#1199).
  assert.equal(words(false, 2), "Stopped with its goal open");
});

void test("the teams of leads left out for being still are looked at too, and one at work settles it (githost#157)", () => {
  const of = (...teams: (boolean | null)[]) => {
    const led = ledOf(
      [
        {
          agents: [],
          more: false,
          quiet: 3,
          quietIds: [2, 3, 4],
          whole: true,
          teams: teams.map((working, i) => ({ accountId: i + 2, working })),
          away: [],
          finished: [],
          opened: [],
        },
      ],
      "ada",
      1,
      LED_SHOWN,
      10 * 60_000,
    );
    assert.equal(movingOf(led.agents, led.quietTeam)?.team, led.quietTeam);
    return led.quietTeam;
  };
  assert.equal(of(), null);
  assert.equal(of(false, false), "still");
  assert.equal(of(false, null), "unknown");
  assert.equal(of(null, true, false), "working");
});

void test("an agent that has read what you wrote says so once it may have answered, until it says something newer (githost#981)", () => {
  const HEARD = 60_000;
  const { run } = row(1, 5, {});
  const heard = (
    over: Partial<Listing.Listed["run"]>,
    more: Partial<Listing.Listed> = {},
    now = HEARD + 60_000,
  ) => {
    const agents = [
      row(1, 5, {
        heardYou: { at: HEARD, wroteAt: null },
        ...more,
        run: { ...run, ...over },
      }),
    ];
    const page = {
      agents,
      more: false,
      quiet: 0,
      quietIds: [],
      whole: true,
      teams: [],
      away: [],
      finished: [],
      opened: [],
    };
    return ledOf([page], "ada", 1, LED_SHOWN, now).agents[0]?.heardYou ?? null;
  };
  const read = { at: HEARD, wroteAt: null };
  // Its turn is over: at rest, asleep or ended.
  assert.deepEqual(heard({ state: "running", resting: HEARD + 1 }), read);
  assert.deepEqual(heard({ state: "asleep", since: HEARD + 1 }), read);
  assert.deepEqual(heard({ state: "none" }), read);
  // Still at it, or at rest from before it read that.
  assert.equal(heard({ state: "running", resting: null }), null);
  assert.equal(heard({ state: "running", resting: HEARD - 1 }), null);
  // What it sent back is an answer to read, whatever it's doing.
  const wrote = { at: HEARD, wroteAt: HEARD + 5 };
  assert.deepEqual(
    heard({ state: "running", resting: null }, { heardYou: wrote }),
    wrote,
  );
  // A status since says it, and a day later nothing needs to.
  const status = { id: 1, text: "Done", issue: null };
  const asleep = { state: "asleep" as const, since: HEARD + 1 };
  assert.equal(heard(asleep, { status: { ...status, at: HEARD + 2 } }), null);
  assert.deepEqual(heard(asleep, { status: { ...status, at: 2 } }), read);
  assert.equal(heard(asleep, {}, HEARD + 24 * 3_600_000), null);
  assert.equal(heard(asleep, { heardYou: undefined }), null);
  // It comes before those at work, who have said something since: it's whom the reader is waiting to hear from.
  const page = {
    agents: [
      row(1, 90, { run: { ...run, state: "running", resting: null } }),
      row(2, 5, { heardYou: read, run: { ...run, ...asleep } }),
    ],
    more: false,
    quiet: 0,
    quietIds: [],
    whole: true,
    teams: [],
    away: [],
    finished: [],
    opened: [],
  };
  assert.deepEqual(
    ledOf([page], "ada", 1, LED_SHOWN, HEARD + 5).agents.map((a) => a.agentId),
    [2, 1],
  );
});

void test("an agent waiting for a review has no second row that says only what it opened (githost#981)", () => {
  const rests = {
    words: "Waiting for you",
    since: 1,
    happened: false,
    forReader: true,
    ended: true,
    wrote: null,
    itsWords: null,
    word: null,
  };
  const said = { text: "On the harbor page", at: 1, issue: null };
  const a = { rests: null, said: null, heardYou: null };
  assert.equal(saidAbove(a), true);
  assert.equal(saidAbove({ ...a, said }), false);
  assert.equal(saidAbove({ ...a, said, rests }), true);
  // It has read what the reader wrote, which nothing above says.
  assert.equal(saidAbove({ ...a, heardYou: { at: 1, wroteAt: null } }), false);
});

void test("one that rests on its person's word with its goal not done says so and keeps its place (githost#1067)", () => {
  const word = 60_000;
  const rested = (answeredAt: number | undefined, setBy = 1) => {
    const idle = held("idle").held;
    const a = row(1, 5);
    return {
      ...a,
      held:
        idle === null || idle === undefined
          ? null
          : {
              ...idle,
              setBy,
              ...(answeredAt === undefined ? {} : { answeredAt }),
            },
      run: { ...a.run, resting: word + 1 },
    };
  };
  const led = (a: Listing.Listed) =>
    ledOf(
      [
        {
          agents: [row(2, 9), a],
          more: false,
          quiet: 0,
          quietIds: [],
          whole: true,
          teams: [],
          away: [],
          finished: [],
          opened: [],
        },
      ],
      "ada",
      1,
      LED_SHOWN,
      word * 2,
    ).agents;
  const first = led(rested(word))[0];
  assert.equal(first?.agentId, 1);
  assert.equal(first.rests?.words, "Resting");
  assert.deepEqual(first.rests.word, {
    at: word,
    yours: true,
    then: "read",
    words: null,
  });
  // Whoever set the goal may have written instead.
  assert.equal(led(rested(word, 7))[0]?.rests?.word?.yours, false);
  // A lead whose team is at work, or may be, is nobody's to go on with: "go ahead" was all it needed (githost#1084).
  assert.equal(stillWithYou(first), true);
  assert.equal(stillWithYou({ ...first, team: "still" }), true);
  assert.equal(stillWithYou({ ...first, team: "working" }), false);
  assert.equal(stillWithYou({ ...first, team: "unknown" }), false);
  // Nor is it at work where it watches the issue for more, unless that's for the viewer's own word there.
  const watches = (who?: number) => {
    const a = rested(word);
    const rests = {
      on: [who === undefined ? "watch" : "review"],
      until: null,
      started: null,
      ...(who === undefined ? {} : { who }),
    };
    return led({ ...a, run: { ...a.run, rests } }).find((r) => r.agentId === 1)
      ?.rests;
  };
  assert.deepEqual(watches()?.word, {
    at: word,
    yours: true,
    then: "read",
    words: null,
  });
  assert.equal(watches(1)?.word, null);
  // Known to wait for nothing, only another word gets it going.
  const nothing = { on: [], until: null, started: null };
  const rows = rested(word);
  const still = { ...rows, run: { ...rows.run, rests: nothing } };
  assert.equal(led(still)[0]?.rests?.word?.then, "but");
  // One whose turn was over before the word came hasn't read it, as far as anybody knows.
  assert.equal(
    led({ ...rows, run: { ...rows.run, resting: word - 1 } })[0]?.rests?.word
      ?.then,
    null,
  );
  // What they wrote, without the name it was for, and cut where it was.
  const wrote = (text: string, cut = false) =>
    led({ ...still, youWrote: { text, cut } })[0]?.rests?.word?.words;
  assert.equal(
    wrote(`@ada/${rows.login} thanks, I'll look\nat it **tomorrow**`),
    "Thanks, I'll look at it tomorrow",
  );
  assert.equal(wrote(`@${rows.login}: go on.`), "Go on.");
  assert.equal(wrote("@ada/other knows."), "@ada/other knows.");
  assert.equal(wrote("I'll look at the tide", true), "I'll look at the tide…");
  // Closed since, it isn't the reader's to go on with, and its red goes (githost#1094).
  const issue = (over: Partial<RefNow>): ReadonlyMap<string, RefNow> =>
    new Map([
      [
        "geo/orbit#4",
        {
          repo: "geo/orbit",
          title: "Orders fail",
          isPull: false,
          state: "closed",
          closedAt: word + 5,
          ...over,
        },
      ],
    ]);
  const asks = (over: Partial<RefNow>) => {
    const h = still.held;
    assert.ok(h !== null);
    const a = led({ ...still, held: { ...h, sentence: "geo/orbit#4" } })[0];
    assert.ok(a !== undefined);
    return goalNamed(a, issue(over));
  };
  const closed = asks({});
  assert.deepEqual(closed.goal?.over, {
    at: word + 5,
    isPull: false,
    merged: false,
  });
  assert.equal(stillWithYou(closed), false);
  // Written to since it was closed, or open still, it's as it was.
  assert.equal(asks({ closedAt: word - 1 }).goal?.over, undefined);
  assert.equal(
    asks({ state: "open", closedAt: undefined }).goal?.over,
    undefined,
  );
  // An answer from the version before doesn't say (githost#931).
  const before = led(rested(undefined));
  assert.equal(before[0]?.agentId, 2);
  assert.equal(before[1]?.rests?.word, null);
});

void test("what a merge left to do is said by the pull request as it reads now, to whoever set the goal or merged it (githost#1084)", () => {
  const a = one({});
  assert.ok(a !== undefined);
  const doneBy = { repo: "geo/orbit", number: 12, at: 9, yours: true };
  const goal = {
    sentence: "Orders never fail",
    setAt: 1,
    state: "done" as const,
    shows: [],
    doneBy,
  };
  const pull: RefNow = {
    repo: "geo/orbit",
    title: "Retry a lost order",
    isPull: true,
    state: "closed",
    closedAt: 9,
    left: { first: { line: 4, text: "Print the list", done: false }, more: 1 },
  };
  const links = (now: RefNow | null) => new Map([["geo/orbit#12", now]]);
  assert.deepEqual(leftOf({ goal, said: null }, links(pull)), {
    ...pull.left,
    repo: "geo/orbit",
    number: 12,
    title: "Retry a lost order",
    at: 9,
  });
  // All ticked, or unread: nothing is said, and never that nothing's left.
  assert.equal(
    leftOf({ goal, said: null }, links({ ...pull, left: undefined })),
    null,
  );
  assert.equal(leftOf({ goal, said: null }, links(null)), null);
  // Somebody else's goal, merged by somebody else, is theirs to hear.
  const theirs = { ...goal, doneBy: { ...doneBy, yours: false } };
  assert.equal(leftOf({ goal: theirs, said: null }, links(pull)), null);
  // One its words name is the reader's only where they merged it.
  const said = { text: "Merge geo/orbit#12", at: 5, issue: null };
  assert.equal(leftOf({ goal: null, said }, links(pull)), null);
  assert.equal(
    leftOf({ goal: null, said }, links({ ...pull, mergedByYou: true }))?.number,
    12,
  );
  // Words from before the merge waited for it; from after, they stand.
  assert.equal(saidBeforeDone({ goal, said }), true);
  assert.equal(saidBeforeDone({ goal, said: { ...said, at: 10 } }), false);
  assert.equal(
    saidBeforeDone({ goal: { ...goal, doneBy: null }, said }),
    false,
  );
  // With nothing said, what it opened isn't said again where that's what was merged.
  const opened = {
    repoId: 1,
    repo: "geo/orbit",
    number: 12,
    kind: "pull" as const,
    title: "Retry a lost order",
    at: 8,
  };
  assert.equal(openedIsDone({ goal, said: null, opened }), true);
  assert.equal(
    openedIsDone({ goal, said: null, opened: { ...opened, number: 13 } }),
    false,
  );
  // It's still with the reader, before those at work, and a finished one with nothing left is nowhere.
  const left = leftOf({ goal, said: null }, links(pull));
  assert.equal(stillWithYou({ ...a, left }), true);
  assert.equal(stillWithYou(a), false);
  assert.deepEqual(
    withLeft(
      [a],
      [
        { ...a, agentId: 7, left },
        { ...a, agentId: 8 },
      ],
    ).map((x) => x.agentId),
    [7, 1],
  );
});

void test("what the viewer did on the pull request that shows a goal done answers it at once, before its record has heard (githost#1098)", () => {
  const HERE = "https://githost.test";
  const NOW = 10_000_000;
  const says = (
    more: Partial<Listing.HeldGoal> = {},
    evidence: Listing.Evidence[] = [
      { kind: "pull_request", ref: "geo/orbit#12" },
    ],
  ) =>
    ledOf(
      [
        {
          agents: [
            row(1, 5, {
              ...held("says_done"),
              mayCall: true,
              held: {
                ...held("says_done").held!,
                claim: { at: NOW - 1_000, evidence },
                ...more,
              },
            }),
          ],
          more: false,
          quiet: 0,
          quietIds: [],
          whole: true,
          teams: [],
          away: [],
          finished: [],
          opened: [],
        },
      ],
      null,
      1,
    ).agents[0]!;
  const now = (more: Partial<RefNow>) =>
    new Map<string, RefNow | null>([
      [
        "geo/orbit#12",
        {
          repo: "geo/orbit",
          title: "Retry a lost order",
          isPull: true,
          state: "open",
          ...more,
        },
      ],
    ]);
  const after = (a: ReturnType<typeof says>, more: Partial<RefNow>) =>
    goalAnswered(a, now(more), 1, HERE, NOW);

  const changed = after(says(), { changesByYou: NOW - 10 });
  assert.equal(waitsSince(changed), null);
  assert.equal(changed.goal?.state, "open");
  const word = { at: NOW - 10, on: { repo: "geo/orbit", number: 12 } };
  assert.deepEqual(saidNotYet(changed), {
    ...word,
    on: { ...word.on, title: null },
    reason: "",
  });
  assert.equal(
    saidNotYet(goalNamed(changed, now({})))?.on?.title,
    "Retry a lost order",
  );
  // Its record says the same once it has heard, until the agent says something newer, and nobody else's word is yours.
  const heard = (by: number, at = 9, pull = true) =>
    saidNotYet(
      one(
        {
          ...held("working"),
          held: {
            ...held("working").held!,
            lastCall: {
              verdict: "not_yet",
              by,
              at,
              reason: "Too small.",
              evidence: [],
              ...(pull ? { pull: word.on } : {}),
            },
          },
        },
        1,
      )!,
    );
  const small = { at: 9, reason: "Too small.", read: undefined };
  assert.deepEqual(heard(1), { ...small, on: { ...word.on, title: null } });
  assert.deepEqual(heard(1, 9, false), { ...small, on: null });
  assert.equal(heard(1, 3), null);
  assert.equal(heard(2), null);
  const merged = after(says(), {
    state: "merged",
    closedAt: NOW - 10,
    mergedByYou: true,
  });
  assert.equal(waitsSince(merged), null);
  assert.equal(merged.goal?.state, "done");
  assert.equal(merged.goal.doneBy?.number, 12);
  assert.equal(merged.goal.merged?.mayTakeBack, false);

  // It has said that it's done again since, or it's long enough ago that its record would have heard: it waits.
  const still = (a: ReturnType<typeof says>, more: Partial<RefNow>) => {
    assert.equal(after(a, more), a);
    assert.notEqual(waitsSince(a), null);
  };
  still(says(), { changesByYou: NOW - 2_000 });
  still(says({ claim: { at: 5, evidence: says().goal!.shows } }), {
    changesByYou: NOW - TELLS_MS,
  });
  // Somebody else merged it, somebody else set the goal, or it gave more than that one: only Done or Not yet answers.
  still(says(), { state: "merged", closedAt: NOW - 10, mergedByYou: false });
  still(says({ setBy: 2 }), { changesByYou: NOW - 10 });
  still(
    says({}, [
      { kind: "pull_request", ref: "geo/orbit#12" },
      { kind: "commit", ref: "geo/orbit@6e998f1" },
    ]),
    { changesByYou: NOW - 10 },
  );
  still(
    says({}, [
      { kind: "pull_request", ref: `${HERE}/geo/orbit/pull/12#issuecomment-4` },
    ]),
    { changesByYou: NOW - 10 },
  );
});

void test("one that left something to look at takes no place from the others, and says nothing where that's over (githost#1113)", () => {
  const left = (accountId: number) => ({
    accountId,
    repoId: 5,
    number: accountId,
    title: "Tides",
    since: 10,
  });
  const led = ledOf(
    [
      {
        agents: [1, 2, 3, 4].map((i) => row(i, i)),
        more: false,
        quiet: 0,
        quietIds: [],
        whole: true,
        teams: [],
        away: [],
        finished: [],
        opened: [],
        unasked: [left(1), left(2)],
      },
    ],
    null,
    null,
    2,
  );
  assert.deepEqual(
    led.agents.map((a) => a.agentId).toSorted((a, b) => a - b),
    [1, 2, 3, 4],
  );
  assert.equal(led.more, false);
  assert.equal(led.whole, true);
  const u = led.agents.find((a) => a.agentId === 1)?.unasked ?? null;
  const names = new Map([[5, "geo/orbit"]]);
  const now = (more: object) =>
    unaskedReadable(
      u,
      names,
      new Map([
        [
          "geo/orbit#1",
          {
            repo: "geo/orbit",
            title: "Tides",
            isPull: true,
            state: "open",
            ...more,
          },
        ],
      ]),
    );
  assert.equal(now({})?.repo, "geo/orbit");
  assert.equal(unaskedReadable(u, new Map(), new Map()), null);
  assert.equal(now({ state: "merged", closedAt: 20 }), null);
  // The reader asked for changes since: it's the agent's again.
  assert.equal(now({ changesByYou: 20 }), null);
  assert.equal(now({ changesByYou: 5 })?.number, 1);
});

void test("an approved change waits for a Merge only while its repository would let it in (githost#1197)", () => {
  const change = {
    accountId: 1,
    approvers: [2],
    repoId: 5,
    number: 1,
    title: "Tides",
    since: 10,
  };
  const names = new Map([[5, "geo/orbit"]]);
  const at = (now: object | null) =>
    toMergeReadable(
      [change],
      names,
      new Map([
        [
          "geo/orbit#1",
          now === null
            ? null
            : {
                repo: "geo/orbit",
                title: "Tides, renamed",
                isPull: true,
                state: "open",
                ...now,
              },
        ],
      ]),
      20,
    ).map((p) => `${p.repo} ${p.title}`);
  for (const mergeState of ["clean", "unstable", "unknown"])
    assert.deepEqual(at({ mergeState }), ["geo/orbit Tides, renamed"]);
  for (const mergeState of ["blocked", "dirty", "draft"])
    assert.deepEqual(at({ mergeState }), [], mergeState);
  assert.deepEqual(at({ state: "merged", closedAt: 20 }), []);
  // Out of the reader's sight; and where its repository didn't answer, what their account was told stands.
  assert.deepEqual(at(null), []);
  assert.deepEqual(toMergeReadable([change], new Map(), new Map(), 20), []);
  assert.equal(toMergeReadable([change], names, new Map(), 20).length, 1);
});

void test("one in an organization's repository waits only for somebody who may merge there (githost#1207)", () => {
  const own = {
    toMerge: [
      {
        accountId: 1,
        approvers: [2],
        repoId: 5,
        number: 1,
        title: "Tides",
        since: 10,
      },
    ],
    still: { pulls: [], more: 1 },
  };
  const { toMerge, still } = withTheirs(own, {
    to_merge: [
      {
        repository_id: 7,
        number: 3,
        agent_id: 4,
        since: "2026-12-29T10:00:00Z",
        approved_by_ids: [9],
        conflicts_since: null,
      },
    ],
    still: [
      {
        repository_id: 7,
        number: 5,
        agent_id: 4,
        since: "2026-12-29T09:00:00Z",
        waits_for: "review",
        reviewer_ids: [9],
        in_conflict: false,
        sent_back: true,
      },
    ],
    still_more_count: 2,
  });
  assert.deepEqual(
    toMerge.map((p) => p.number),
    [3, 1],
  );
  assert.equal(still.pulls[0]?.on[0], 9);
  assert.equal(still.pulls[0].sentBack, true);
  assert.equal(still.pulls[0].inConflict, undefined);
  assert.equal(still.more, 3);
  assert.deepEqual(withTheirs(own, undefined), own);
  const names = new Map([
    [5, "ada/tides"],
    [7, "harbor/site"],
  ]);
  const titles = (now?: object) =>
    toMergeReadable(
      toMerge,
      names,
      new Map(
        now === undefined
          ? []
          : [
              [
                "harbor/site#3",
                {
                  repo: "harbor/site",
                  title: "The new ferry times",
                  isPull: true,
                  state: "open" as const,
                  mergeState: "clean" as const,
                  ...now,
                },
              ],
            ],
      ),
      20,
    ).map((p) => p.title);
  assert.deepEqual(titles({ mayMerge: true }), [
    "The new ferry times",
    "Tides",
  ]);
  // They only read there now, or somebody else merged it.
  assert.deepEqual(titles({}), ["Tides"]);
  assert.deepEqual(titles({ mayMerge: true, state: "merged" }), ["Tides"]);
  // Its repository didn't answer: it's there, by its number.
  assert.deepEqual(titles(), ["Pull request #3", "Tides"]);
});

void test("an approved change in conflict waits for the reader until they write there, and again an hour after (githost#1197)", () => {
  const HOUR = 3_600_000;
  const change = {
    accountId: 1,
    approvers: [],
    repoId: 5,
    number: 1,
    title: "Tides",
    since: 10,
    conflicts: "approved" as const,
  };
  const mend = (
    mergeState: "clean" | "dirty" | "behind",
    wroteByYou: number | undefined,
    now: number,
    of: object = change,
  ) =>
    toMergeReadable(
      [{ ...change, conflicts: undefined, ...of }],
      new Map([[5, "geo/orbit"]]),
      new Map([
        [
          "geo/orbit#1",
          {
            repo: "geo/orbit",
            title: "Tides",
            isPull: true,
            state: "open" as const,
            mergeState,
            mergeOf: { head: "abc", base: "main", wroteByYou },
          },
        ],
      ]),
      now,
    ).map((p) => p.mend);
  const [first] = mend("dirty", undefined, 20);
  assert.equal(first?.why, "conflicts");
  assert.equal(first.wroteAt, undefined);
  // What they wrote before it conflicted says nothing of that.
  assert.equal(mend("dirty", 5, 20)[0]?.wroteAt, undefined);
  assert.deepEqual(mend("dirty", 15, 20), []);
  assert.equal(mend("dirty", 15, 15 + HOUR)[0]?.wroteAt, 15);
  // Mended, though their account hasn't heard yet.
  assert.deepEqual(mend("clean", undefined, 20), []);
  assert.equal(mend("behind", undefined, 20, {})[0]?.why, "behind");
});

void test("what the viewer sent back stays, whoever leads its agent, until it says again that it's done (githost#1142)", () => {
  const NOW = 100 * 24 * 3_600_000;
  const back = (state: Listing.GoalState, at: number, by = 7) => {
    const h = held(state);
    return {
      ...h,
      held:
        h.held === null || h.held === undefined
          ? null
          : {
              ...h.held,
              lastCall: {
                verdict: "not_yet" as const,
                by,
                at,
                reason: "One rule is gone",
                evidence: [],
              },
            },
    };
  };
  const sent = (more: Partial<Listing.Listed>) => {
    const a = one(more, 7);
    return a !== undefined && wasSentBack(a);
  };
  assert.equal(sent(back("working", NOW - 1)), true);
  assert.equal(sent(back("says_done", NOW - 1)), false);
  assert.equal(sent(back("done", NOW - 1)), false);
  assert.equal(sent(back("working", NOW - 1, 8)), false);
  assert.equal(sent(back("idle", NOW - 80 * 24 * 3_600_000)), true);
  assert.equal(sent(held("working")), false);
  // Said of the goal before this one.
  const said = back("working", NOW - 5);
  assert.equal(
    sent({
      held: said.held === null ? null : { ...said.held, setAt: NOW - 1 },
    }),
    false,
  );
  const page = {
    agents: [],
    more: false,
    quiet: 0,
    quietIds: [],
    whole: true,
    teams: [],
    away: [],
    finished: [],
    opened: [],
  };
  const led = ledOf(
    [
      {
        ...page,
        sentBack: [
          row(3, 5, back("working", NOW - 9)),
          row(4, 5, back("working", NOW - 2)),
        ],
      },
      page,
    ],
    null,
    7,
  );
  assert.deepEqual(
    led.sentBack.map((a) => a.agentId),
    [4, 3],
  );
  assert.equal(led.agents.length, 0);
  // With what they said is missing.
  assert.deepEqual(led.sentBack[0]?.goal?.notYet, {
    at: NOW - 2,
    on: null,
    reason: "One rule is gone",
    read: undefined,
  });
});

void test("one that was sent back leads to what it has made since, and says what has to happen before it goes on (githost#1142)", () => {
  const notYet = { at: 100, on: null, reason: "" };
  const goal: LedGoal = {
    sentence: "Tides",
    setAt: 1,
    state: "open",
    shows: [],
    doneBy: null,
    notYet,
  };
  const pushed = {
    repoId: 5,
    repo: null,
    on: { branch: "main", oid: "a".repeat(40) },
    title: "Tides",
    at: 101,
  };
  assert.equal(pushedSinceBack({ goal, pushed }), pushed);
  assert.equal(pushedSinceBack({ goal, pushed: null }), null);
  // Home may hear the answer before the listing does: that push is what was sent back.
  assert.equal(pushedSinceBack({ goal, pushed: { ...pushed, at: 99 } }), null);
  assert.equal(
    pushedSinceBack({ goal: { ...goal, state: "says_done" }, pushed }),
    null,
  );
  assert.equal(
    pushedSinceBack({ goal: { ...goal, notYet: undefined }, pushed }),
    null,
  );
  const stop = {
    why: "by you",
    chosen: true,
    since: 1,
    until: null,
    act: null,
    budget: null,
  };
  assert.equal(goesOnOnce(stop)?.act, "Start it again");
  // Its page has no button for that until its session has ended.
  assert.deepEqual(goesOnOnce({ ...stop, ending: true }), {
    not: "while it's stopped",
    act: null,
  });
  const failed = { ...stop, chosen: false };
  assert.equal(goesOnOnce({ ...failed, act: "start" })?.act, "Start it again");
  assert.deepEqual(goesOnOnce({ ...failed, act: "fund", budget: 5 }), {
    not: "until it has more budget",
    act: "Give it more",
  });
  // Whoever it worked for has left.
  assert.equal(goesOnOnce(failed)?.act, "Take it over");
  assert.equal(goesOnOnce({ ...failed, until: 9 }), null);
});

void test("words from before the request aren't shown as the answer to it (githost#1130)", () => {
  const asked: Parameters<typeof quietSinceAsked>[0] = {
    goal: {
      sentence: "Say which boat took the most in August",
      state: "open",
      shows: [],
      doneBy: null,
      setAt: 10,
    },
    said: { text: "They took 1,240 euros in July.", at: 5, issue: null },
    opened: null,
    rests: null,
    heardYou: null,
  };
  assert.equal(quietSinceAsked(asked), true);
  const opened = {
    repoId: 1,
    repo: "mara/boats",
    number: 12,
    kind: "pull" as const,
    title: "July",
  };
  assert.equal(
    quietSinceAsked({ ...asked, said: null, opened: { ...opened, at: 5 } }),
    true,
  );
  for (const over of [
    { said: { text: "The Anna, so far.", at: 11, issue: null } },
    { said: null, opened: { ...opened, at: 11 } },
    // It has said nothing at all, which its row says in its own way.
    { said: null },
    // It answered in a message.
    { heardYou: { at: 11, wroteAt: 12 } },
    { goal: null },
  ])
    assert.equal(quietSinceAsked({ ...asked, ...over }), false);
});
