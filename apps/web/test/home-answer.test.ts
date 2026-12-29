// Home's opening line (lib/home/answer.ts): what's the reader's to put right first, one entry a cause, in every
// organization, and never "none waits" from something that couldn't be read or wasn't heard from.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  answerOf,
  isWrong,
  foldedOf,
  moreWords,
  needSaid,
  lessOver,
  troublesOf,
} from "../src/lib/home/answer.ts";
import {
  lastSpent,
  usualOf,
  usualWords,
} from "../src/lib/account/usual-day.ts";
import { CAUSES, causeRow } from "@githost/lib/causes";
import type { Needs, Spend } from "@githost/rest/home";
import {
  failedAt,
  failedWhen,
  failingOf,
  fixWaiting,
  failsLonger,
  newerSaid,
  othersSaid,
  runsSaid,
  failingTitle,
  issueAbout,
  issueOf,
  type Failing,
} from "../src/lib/home/failing.ts";

const when = (): string => "at 5:00 AM";
type Agent = Needs["agents"][number];
type Group = Needs["groups"][number];
const SINCE = "2026-12-18T06:00:00Z";
const bot = (login: string | null): Agent["agent"] => ({
  login,
  id: login === null ? 0 : Buffer.from(login).reduce((n, c) => n * 31 + c, 7),
  type: "Bot",
  html_url: null,
});
const group = (
  why: string | null,
  n: number,
  over: Partial<Group> = {},
): Group => ({
  need: "stuck",
  why,
  agents_count: n,
  since: SINCE,
  until: null,
  yours: false,
  about: null,
  lead: null,
  machine: null,
  owner: "harbor",
  ...over,
});
/** What the reader is told: `groups`, and the agents that are named. */
const needs = (groups: Group[], agents: Agent[] = [], more = false): Needs => {
  const count = (need: Group["need"]) =>
    groups.reduce((n, g) => (g.need === need ? n + g.agents_count : n), 0);
  return {
    as_of: "2026-12-18T17:00:00Z",
    stuck_count: count("stuck"),
    asks_count: count("asks"),
    idle_count: count("idle"),
    waits_count: count("waits"),
    unheard_count: count("unheard"),
    more,
    groups,
    agents,
  };
};
const agent = (
  login: string,
  why: string | null,
  over: Partial<Agent> = {},
): Agent => ({
  agent: bot(login),
  need: "stuck",
  why,
  since: SINCE,
  until: null,
  lead: null,
  working: null,
  started_by: null,
  asked_on: null,
  message_id: null,
  other_questions_count: 0,
  window: null,
  ...over,
});
/** One agent with one thing wrong, named. */
const one = (login: string, why: string, over: Partial<Group> = {}): Needs =>
  needs([group(why, 1, over)], [agent(login, why)]);
const spend = (
  before: number[],
  today: number,
  since = "2026-12-01T00:00:00Z",
): Spend => ({
  as_of: "2026-12-18T17:00:00Z",
  time_zone: "UTC",
  since,
  basis: "estimate",
  today_usd: today,
  days: [...before, today].map((usd, i) => ({
    date: `2026-12-${String(11 + i)}`,
    usd,
  })),
  // The first day anything was spent, which may be half counted, is before them.
  month: [before[0] ?? 0, ...before, today].map((usd, i) => ({
    date: new Date(Date.UTC(2026, 11, 18 - before.length + i - 1))
      .toISOString()
      .slice(0, 10),
    usd,
  })),
  left_usd: null,
  runs_out_at: null,
  unlimited_agents_count: 0,
  unlimited_agents_more: false,
  leads: [],
  left_out: [],
});
const WEEK = [4, 5, 4.6, 4.8, 4.2, 4.6, 14];
const say = (
  n: Needs | null,
  sp: Spend | null = spend(WEEK, 2),
  over: Partial<Parameters<typeof answerOf>[0]> = {},
) => {
  const a = answerOf({
    needs: n,
    spend: sp,
    troubles: n === null ? [] : troublesOf(n, "mara", when),
    anyAgents: true,
    ...over,
  });
  return `${a.lead}|${a.rest}`;
};
const waiting = (
  names: (string | null)[],
  over: {
    agents?: boolean;
    yours?: boolean;
    others?: boolean;
    whole?: boolean;
  } = {},
) => ({
  waiting: {
    names,
    agents: true,
    yours: true,
    whole: true,
    ...over,
  },
});

void test("a spent budget is one thing, however many agents it stopped, with who can fund it", () => {
  const lead = needs([
    group("budget", 100, { about: bot("harbor/launch-lead") }),
  ]);
  assert.equal(say(lead), "100 agents are out of budget.|");
  const [t] = troublesOf(lead, "mara", when);
  assert.match(t!.detail!, /^The money comes from launch-lead\. They go on/);
  assert.deepEqual(t!.act, { kind: "fund", agent: "harbor/launch-lead" });
  const [own] = troublesOf(
    one("mara/scout", "budget", { yours: true }),
    "mara",
    when,
  );
  assert.equal(own!.title, "scout is out of budget");
  assert.match(own!.detail!, /^The money comes from you\. scout goes on/);
  assert.deepEqual(own!.act, { kind: "fund", agent: "mara/scout" });
  // Somebody else's money, whom the reader isn't told of: no name, and no Fund.
  const [theirs] = troublesOf(one("mara/scout", "budget"), "mara", when);
  assert.match(theirs!.detail!, /^scout goes on from where it stopped/);
  assert.deepEqual(theirs!.act, { kind: "agents" });
});

void test("a lead that stopped with its goal open is said to whoever set the goal, and leads to where they say whether it's done (githost#1199)", () => {
  const idle = { need: "idle" as const };
  const quiet = needs(
    [group(null, 1, idle)],
    [agent("harbor/shop-lead", null, idle)],
  );
  assert.equal(say(quiet), "shop-lead stopped, and waits for you to check.|");
  const [t] = troublesOf(quiet, "mara", when);
  assert.equal(
    t!.detail,
    "Its goal is still open. Look at what it said last, and say whether it's done.",
  );
  assert.deepEqual(t!.act, { kind: "check", agent: "harbor/shop-lead" });
  assert.equal(
    say(needs([group(null, 3, idle)])),
    "3 agents stopped, and wait for you to check.|",
  );
  // Several are one entry, which says who, after whatever is wrong with fewer.
  const many = Array.from({ length: 15 }, (_, i) =>
    agent(`harbor/a${String(i)}`, null, idle),
  );
  const both = troublesOf(
    needs(
      [group(null, 15, idle), group("no-key", 1)],
      [agent("harbor/scout", "no-key"), ...many],
    ),
    "mara",
    when,
  );
  assert.deepEqual(
    both.map((x) => x.title),
    [
      "scout can't go on: there's no Claude secret for it to use",
      "15 agents stopped, and wait for you to check",
    ],
  );
  assert.equal(
    both[1]!.detail,
    "a0, a1, a2 and 12 more. Their goals are still open. Each one's page has what it said last, and is where you say whether it's done.",
  );
  // Its goal was set by a lead somebody stopped: that lead is the one to put right.
  const lead = bot("harbor/launch-lead");
  assert.equal(
    say(
      needs(
        [group(null, 1, { ...idle, lead })],
        [agent("harbor/shop-lead", null, { ...idle, lead })],
      ),
    ),
    "launch-lead is stopped, and shop-lead is waiting for launch-lead.|",
  );
});

void test("the cause leads, spend far past usual joins it, and several causes are counted", () => {
  assert.equal(
    say(one("jun/fixer", "turn-refused"), spend(WEEK, 14.1)),
    "fixer can't go on: Claude refused its last turn. Spend is three times the usual.|",
  );
  assert.equal(
    say(needs([group("turn-refused", 3)])),
    "3 agents can't go on: Claude refused their last turns.|",
  );
  assert.equal(
    say(
      needs([
        group("budget", 5),
        group("disk-full", 2),
        group("no-key", 1),
        group("unanswered", 1),
      ]),
    ),
    "4 things have gone wrong.|",
  );
  // One that stopped with its goal open has nothing wrong with it, and is said apart (githost#1199).
  const idle = (n: number) => group(null, n, { need: "idle" });
  assert.equal(
    say(needs([group("budget", 5), group("disk-full", 2), idle(1)])),
    "2 things have gone wrong, and an agent waits for you to check.|",
  );
  assert.equal(
    say(needs([group("turn-refused", 3), idle(2)])),
    "3 agents can't go on: Claude refused their last turns, and 2 agents wait for you to check.|",
  );
  // A cause this version doesn't know is said without one, never left out.
  assert.equal(say(needs([group(null, 2)])), "2 agents can't go on.|");
});

void test("a turn Claude refused leads to Wake on the agent's page, never to starting another (githost#915)", () => {
  const acts = (of: Needs): unknown[] =>
    troublesOf(of, "jun", when).map((t) => [t.act, t.detail]);
  assert.deepEqual(acts(one("jun/fixer", "turn-refused")), [
    [
      { kind: "wake", agent: "jun/fixer" },
      "Wake, or a message, has fixer try again in the same conversation.",
    ],
  ]);
  assert.deepEqual(acts(needs([group("turn-refused", 3)])), [
    [
      { kind: "agents" },
      "Wake, or a message, has each of them try again in the same conversation.",
    ],
  ]);
});

void test("an agent a message wakes leads to Wake, which has what it was asked, never to starting another session (githost#1009)", () => {
  for (const cause of ["githost-away", "harness-failed", "provider-away"])
    assert.deepEqual(
      troublesOf(one("jun/fixer", cause), "jun", when).map((t) => [
        t.act,
        t.detail,
      ]),
      [
        [
          { kind: "wake", agent: "jun/fixer" },
          "Wake, or a message, has fixer try again in the same conversation.",
        ],
      ],
      cause,
    );
  assert.deepEqual(
    troublesOf(one("jun/fixer", "no-githost"), "jun", when).map((t) => t.act),
    [{ kind: "wake", agent: "jun/fixer" }],
  );
});

void test("a session its computer won't wake for want of the plugin leads to Renew, never to starting it again (githost#468)", () => {
  const acts = (of: Needs): unknown[] =>
    troublesOf(of, "jun", when).map((t) => [t.title, t.act, t.detail]);
  assert.deepEqual(acts(one("jun/fixer", "no-plugin")), [
    [
      "fixer can't go on: its session came up without githost's plugin",
      { kind: "start-fresh", agent: "jun/fixer" },
      "The plugin keeps an agent to its budget. Renewed, fixer goes on in a fresh session that has it.",
    ],
  ]);
  assert.deepEqual(acts(needs([group("no-plugin", 2)])), [
    [
      "2 agents can't go on: their sessions came up without githost's plugin",
      { kind: "agents" },
      "The plugin keeps agents to their budget. Renewed, each of them goes on in a fresh session that has it.",
    ],
  ]);
});

void test("several stopped by one computer lead to that computer, whose page names it", () => {
  const act = (n: number, machine: Group["machine"]) =>
    troublesOf(needs([group("credential", n, { machine })]), "mara", when)[0]
      ?.act;
  assert.deepEqual(act(2, { id: "r1", owner: null }), {
    kind: "computer",
    id: "r1",
    org: null,
  });
  assert.deepEqual(act(2, { id: "r1", owner: "harbor" }), {
    kind: "computer",
    id: "r1",
    org: "harbor",
  });
  assert.deepEqual(act(2, null), { kind: "agents" });
  // One agent's own page says which computer it's on.
  assert.deepEqual(act(1, { id: "r1", owner: null }), { kind: "agents" });
});

void test("a stopped lead is one line with the agents that wait for it (githost#157)", () => {
  const lead = { lead: bot("harbor/shop-lead") };
  const three = needs(
    [
      group("harness-failed", 2, lead),
      group("turn-refused", 1, lead),
      group("budget", 1),
    ],
    [
      agent("harbor/a", "harness-failed", lead),
      agent("harbor/b", "harness-failed", lead),
      agent("harbor/c", "turn-refused", lead),
      agent("harbor/d", "budget"),
    ],
  );
  assert.deepEqual(
    troublesOf(three, "mara", when).map((t) => t.title),
    [
      "shop-lead is stopped, and 3 agents are waiting for shop-lead",
      "d is out of budget",
    ],
  );
  // The lead has something wrong itself: one line, with what's wrong with it and what puts that right.
  const under = [group("turn-refused", 1, lead)];
  const c = agent("harbor/c", "turn-refused", lead);
  const says = (g: Group, l: Agent) => {
    const all = troublesOf(needs([g, ...under], [l, c]), "mara", when);
    assert.equal(all.length, 1);
    return all[0]!;
  };
  const broke = says(
    group("budget", 1, { yours: true }),
    agent("harbor/shop-lead", "budget"),
  );
  assert.equal(
    broke.title,
    "shop-lead is out of budget, and c is waiting for shop-lead",
  );
  assert.deepEqual(broke.act, { kind: "fund", agent: "harbor/shop-lead" });
  const limited = says(
    group("limit", 1, { need: "waits", until: SINCE }),
    agent("harbor/shop-lead", "limit", { need: "waits" }),
  );
  assert.equal(
    limited.title,
    "shop-lead waits until its Claude limit lifts at 5:00 AM, and c is waiting for shop-lead",
  );
  assert.equal(limited.act, null);
  const silent = needs(
    [group("late", 1, { need: "unheard" }), ...under],
    [agent("harbor/shop-lead", "late", { need: "unheard" }), c],
  );
  assert.equal(
    say(silent, null),
    "shop-lead isn't getting messages, and c is waiting for shop-lead.|",
  );
  // One that asked its stopped lead waits for it too, and isn't said to wait for the reader.
  const asked = needs(
    [group(null, 1, { need: "asks", ...lead })],
    [agent("harbor/a", "issue", { need: "asks", ...lead })],
  );
  assert.equal(
    say(asked),
    "shop-lead is stopped, and a is waiting for shop-lead.|",
  );
  // Too many to name them all: who waits for whom isn't known, so it's said only that the lead can't act.
  assert.equal(
    say(
      needs(
        [group("harness-failed", 30, lead)],
        [agent("harbor/a", "harness-failed", lead)],
      ),
    ),
    "shop-lead can't go on, and 30 agents are waiting for shop-lead.|",
  );
});

void test("what goes on by itself is news with its end, asks nothing, and comes after what's the reader's (githost#157)", () => {
  const limit = group("limit", 4, {
    need: "waits",
    until: "2026-12-18T22:00:00Z",
    yours: true,
  });
  const [t] = troublesOf(needs([limit]), "mara", when);
  assert.equal(t!.act, null);
  const news =
    "4 agents wait until your Claude limit lifts at 5:00 AM. They go on by themselves.";
  assert.equal(say(needs([limit]), null), `${news}|`);
  // With something to put right, its entry says it and the heading doesn't: what needs somebody stays short.
  assert.equal(
    say(needs([limit, group("budget", 2)]), null, waiting(["scout"])),
    "2 agents are out of budget.|scout is waiting for you.",
  );
  // Whose limit it is isn't always the reader's to know; past its time, it's theirs to look at.
  assert.match(
    say(needs([{ ...limit, yours: false }])),
    /wait until their Claude limit lifts/,
  );
  assert.equal(
    say(needs([group("limit", 2)]), null),
    "2 agents are out of Claude usage.|",
  );
  assert.match(
    say(needs([group(null, 2, { need: "waits" })]), null),
    /^2 agents wait for room on a machine\. They go on by themselves\.\|$/,
  );
});

void test("beside agents that wait for a limit, it isn't said that none waits (githost#157)", () => {
  const limit = group("limit", 1, { need: "waits", until: SINCE });
  assert.doesNotMatch(say(needs([limit]), null, waiting([])), /None/);
});

void test("that none waits is never said, since an agent may need something it didn't mark (githost#157, githost#1129)", () => {
  assert.equal(
    say(needs([])),
    "Here's how your agents stand.|Spend is within the usual.",
  );
  assert.equal(say(needs([]), null), "Here's how your agents stand.|");
  assert.equal(
    say(needs([]), spend(WEEK, 14.1)),
    "Spend is three times the usual.|",
  );
  assert.equal(
    say(needs([]), null, { anyAgents: false }),
    "No agents at work yet.|",
  );
  // A newcomer's first agent has nothing to ask yet. One that waits for them is still what comes first.
  assert.equal(
    say(needs([]), null, { unstarted: ["tide-reader"] }),
    "tide-reader hasn't started yet.|",
  );
  assert.equal(
    say(needs([]), null, { unstarted: ["tide-reader", "bell-ringer"] }),
    "None of your agents has started yet.|",
  );
  assert.match(say(null), /^Home couldn't read how your agents are doing/);
  assert.equal(
    say(needs([], [], true), null),
    "Here's how your agents stand.|",
  );
  assert.equal(
    say(needs([]), null, waiting([], { whole: false })),
    "Here's how your agents stand.|",
  );
  const silent = { need: "unheard" as const };
  assert.equal(
    say(
      needs([group("late", 1, silent)], [agent("mara/tide", "late", silent)]),
      null,
    ),
    "tide isn't getting messages.|",
  );
  // Minutes after it stopped it may well hear again by itself: news, and nothing wrong.
  const both = troublesOf(
    needs([group("late", 2, silent), group("recent", 4, silent)]),
    "mara",
    when,
  );
  assert.deepEqual(
    both.map((t) => [t.title, isWrong(t), t.incident.cause]),
    [
      ["2 agents aren't getting messages", true, "late"],
      ["4 agents just stopped getting messages", false, "recent"],
    ],
  );
  assert.deepEqual(
    troublesOf(
      needs([
        group("limit", 9, { need: "waits", until: SINCE }),
        group("recent", 3, silent),
        group("budget", 1),
      ]),
      "mara",
      when,
    ).map((t) => t.title),
    [
      "An agent is out of budget",
      "3 agents just stopped getting messages",
      "9 agents wait until their Claude limit lifts at 5:00 AM",
    ],
  );
  assert.equal(
    say(needs([group("recent", 3, silent)]), null, waiting([])),
    "3 agents just stopped getting messages.|",
  );
});

void test("an entry says which need its agents have, so a page can list just those (githost#388)", () => {
  const [entry] = troublesOf(
    needs([group("late", 3, { need: "unheard" })]),
    null,
    when,
  );
  assert.deepEqual(
    [entry?.incident.need, entry?.incident.cause],
    ["unheard", "late"],
  );
});

void test("there's no usual day until seven whole ones are counted", () => {
  assert.equal(usualOf(spend(WEEK, 14, "2026-12-11T09:00:00Z")), null);
  assert.equal(usualOf(spend(WEEK, 14, "2026-12-10T09:00:00Z"))?.usd, 4.6);
  assert.equal(usualOf(spend([0, 0, 0, 0, 0, 0, 3], 9)), null);
  // High for days, it says since which; the first such day has only itself to say.
  const low = [4, 4, 4, 4, 4, 4, 4];
  const of = (days: number[], today: number) =>
    usualOf(spend(days, today, "2026-11-01T00:00:00Z"));
  assert.deepEqual(of(low, 14), {
    usd: 4,
    times: 3.5,
    high: true,
    since: null,
  });
  assert.equal(of([4, 4, 4, 4, 14, 14, 14], 14)?.since, "2026-12-15");
  // It's still high once most of the week has been: what's high never becomes the usual.
  assert.deepEqual(of([...low, 14, 14, 14, 14, 14, 14], 14), {
    usd: 4,
    times: 3.5,
    high: true,
    since: "2026-12-12",
  });
  // Early in the day it's high since then all the same, and a day that wasn't ends it.
  assert.deepEqual(of([...low, 14, 14], 1), {
    usd: 4,
    times: 0.25,
    high: false,
    since: "2026-12-16",
  });
  assert.equal(of([...low, 14, 4], 14)?.since, null);
  // Spend that rises slowly is its own usual.
  assert.equal(of([4, 4, 5, 5, 6, 6, 7, 7, 8, 9, 10], 11)?.high, false);
  // A few cents is never three times anything worth saying.
  const cents = [0.1, 0.1, 0.1, 0.1, 0.1, 0.1, 0.1];
  assert.equal(usualOf(spend(cents, 0.4))?.high, false);
});

void test("the usual day is said in the same words on Home and on Spend", () => {
  const says = (today: number) => {
    const even = [4.6, 4.6, 4.6, 4.6, 4.6, 4.6, 4.6];
    const usual = usualOf(spend(even, today, "2026-11-01T00:00:00Z"));
    return usual === null ? null : usualWords(usual);
  };
  assert.equal(says(14), "Three times the usual, about $4.60 a day");
  // 5.9 times isn't "five times" to somebody who sees both amounts.
  assert.equal(says(27), "Nearly six times the usual, about $4.60 a day");
  assert.equal(says(5), "A usual day is about $4.60");
  const of = { usd: 80.4, times: 3.5, high: true, since: "2026-12-21" };
  assert.equal(
    usualWords(of),
    "Three times the usual, about $80 a day. High since Dec 21",
  );
  assert.equal(
    usualWords({ ...of, times: 0.2, high: false }),
    "High since Dec 21. A usual day was about $80",
  );
});

const failing = (
  repo: string,
  since: number,
  on: Failing["on"] = null,
): Failing => ({
  repo,
  branch: "main",
  since,
  check: { name: "test", url: null, run: 12 },
  commit: null,
  on,
  working: [],
  assigned: [],
  newer: null,
  last: undefined,
  others: undefined,
});

void test("the words for what's gone wrong are a sentence of the line, for the page to link, and nothing where nothing is", () => {
  const line = (n: Needs, waits = false) =>
    answerOf({
      needs: n,
      spend: spend(WEEK, 2),
      troubles: troublesOf(n, "mara", when),
      anyAgents: true,
      ...(waits ? waiting(["note"]) : {}),
    });
  const several = line(needs([group("budget", 5), group("no-key", 1)]), true);
  assert.equal(several.wrong, "2 things have gone wrong.");
  assert.ok(several.lead.startsWith(several.wrong));
  const one = line(needs([group("budget", 1)]));
  assert.ok(one.wrong !== "" && one.lead.startsWith(one.wrong));
  assert.equal(line(needs([]), true).wrong, "");
});

void test("one failing branch is said whole, several are counted, and beside anything else all of it is counted", () => {
  const branches = [
    failing("harbor/host", 1),
    failing("harbor/program", 2),
    failing("harbor/books", 3),
  ];
  assert.equal(
    say(needs([group("budget", 21)]), null, { failing: branches }),
    "4 things have gone wrong.|",
  );
  assert.equal(
    say(needs([]), null, { failing: branches.slice(0, 1) }),
    "harbor/host's main branch is failing.|",
  );
  // Only branches: their number says what's wrong, and each entry which.
  assert.equal(
    say(needs([]), null, { failing: branches.slice(0, 2) }),
    "2 main branches are failing.|",
  );
});

void test("only a failing branch is news: passing and not known yet show nothing, one that nobody is on first", () => {
  const repo = (
    name: string,
    checks: unknown,
    working?: readonly { readonly accountId: number; readonly login: string }[],
  ) =>
    ({
      ...(working === undefined ? {} : { working }),
      repoId: 1,
      name,
      ownerLogin: "harbor",
      defaultBranch: "trunk",
      checks,
    }) as never;
  const on = { number: 7, title: "Fix the floor", isPull: false };
  const found = failingOf([
    repo(
      "in-hand",
      {
        state: "failing",
        since: 2,
        commit: "d",
        check: null,
        newer: null,
        on: { ...on, number: 8 },
      },
      [{ accountId: 5, login: "gate-green" }],
    ),
    repo("passing", {
      state: "passing",
      since: 1,
      commit: "a",
      check: null,
      newer: null,
      on: null,
    }),
    repo("unknown", null),
    repo("none", {
      state: "none",
      since: null,
      commit: null,
      check: null,
      newer: null,
      on: null,
    }),
    repo("later", {
      state: "failing",
      since: 20,
      commit: "b",
      check: { name: "lint", url: null, run: null },
      newer: "checking",
      on: null,
    }),
    repo("first", {
      state: "failing",
      since: 10,
      commit: "c",
      check: { name: "test", url: null, run: 3 },
      newer: null,
      on,
    }),
  ]);
  assert.deepEqual(
    found.map((f) => [
      f.repo,
      f.branch,
      f.newer,
      f.on?.number ?? null,
      f.working,
    ]),
    [
      ["harbor/first", "trunk", null, 7, []],
      // The longest failing of the three, and after it: an agent is on it.
      ["harbor/in-hand", "trunk", null, 8, ["harbor/gate-green"]],
      // Last: a newer commit is being checked, so it may be fixed already.
      ["harbor/later", "trunk", "checking", null, []],
    ],
  );
  assert.equal(
    failingTitle(found[0]!),
    "harbor/first's trunk branch is failing",
  );
  // The issue it offers names the commit, which is what says afterward that somebody's on it.
  const issue = new URL(
    issueAbout(found[2]!, "https://githost.ai"),
    "https://githost.ai",
  );
  assert.equal(issue.pathname, "/harbor/later/issues/new");
  assert.equal(issue.searchParams.get("title"), "trunk is failing: lint");
  assert.equal(
    issue.searchParams.get("body"),
    "`lint` failed on `trunk`, at [b](https://githost.ai/harbor/later/commit/b). [What it said](https://githost.ai/harbor/later/commit/b).\n\nFind out why, and get `trunk` passing again.",
  );
});

void test("a failure that a newer commit may have mended says so, whether that's being checked or nothing has checked it", () => {
  const one = failing("harbor/host", 1);
  assert.equal(newerSaid(one), undefined);
  assert.equal(
    newerSaid({ ...one, newer: "checking" }),
    "A newer commit is being checked.",
  );
  assert.equal(
    newerSaid({ ...one, newer: "unchecked" }),
    "The newest commit hasn't been checked, so this may be fixed already.",
  );
});

void test("a check that failed and hasn't run since says so, whatever passed meanwhile, and after those that fail for certain (githost#1147)", () => {
  const day = 86_400_000;
  const one = failing("harbor/host", 1);
  const last = {
    commit: "a",
    at: 1,
    url: null,
    run: null,
    workflow: null,
    byHand: null,
    again: null,
  } as const;
  assert.equal(newerSaid({ ...one, last }), undefined);
  assert.equal(
    newerSaid({ ...one, last: { ...last, again: "no" } }),
    "The test check hasn't run since it failed, so this may be fixed already.",
  );
  assert.equal(
    newerSaid({ ...one, last: { ...last, again: "running" } }),
    "The test check is running again now.",
  );
  // Where to look, or to run it again where it can be started by hand, on the runs of its workflow.
  const href = "/harbor/host/actions?workflow=5";
  const no = { ...last, workflow: 5, again: "no" } as const;
  assert.equal(runsSaid({ ...one, last: { ...last, again: "no" } }), undefined);
  assert.equal(runsSaid({ ...one, last: { ...no, again: null } }), undefined);
  assert.deepEqual(runsSaid({ ...one, last: no }), {
    before: "",
    link: "See its runs",
    href,
    byHand: false,
  });
  const byHand = { ...one, last: { ...no, byHand: "Nightly" } };
  assert.deepEqual(runsSaid(byHand), {
    before: "To find out, ",
    link: "run its workflow, Nightly, again",
    href: `${href}&run=1`,
    byHand: true,
  });
  // Of several, one workflow is one check, and the line is about them all.
  const several = (count: number, running = false) => ({
    ...byHand,
    others: { count, names: ["gate"], running },
  });
  assert.equal(
    runsSaid(several(1))?.link,
    "run test's workflow, Nightly, again",
  );
  assert.equal(
    newerSaid(several(1)),
    "Neither has run since, so this may be fixed already.",
  );
  assert.equal(
    newerSaid(several(2)),
    "None of them has run since, so this may be fixed already.",
  );
  assert.equal(
    newerSaid(several(1, true)),
    "The test check hasn't run since it failed, so this may be fixed already.",
  );
  // Its fix is open and isn't in yet, so it isn't fixed already, and running it again would tell nothing (githost#1130).
  const on = { number: 23, title: "It fails", isPull: false, fix: 27 };
  assert.equal(fixWaiting({ ...byHand, on }), 27);
  assert.equal(newerSaid({ ...byHand, on }), undefined);
  assert.equal(runsSaid({ ...byHand, on }), undefined);
  const running = { ...byHand, on, last: { ...no, again: "running" } } as const;
  assert.equal(fixWaiting(running), undefined);
  assert.equal(newerSaid(running), "The test check is running again now.");
  // Failing for a week, it last failed last night, and that night's run is where to look, never the first one's.
  const week = {
    ...one,
    commit: "a",
    check: { name: "test", url: "https://ci.example/1", run: 3 },
    last: { ...last, commit: "b" },
  };
  assert.equal(failedAt(week), "/harbor/host/commit/b");
  const url = "https://ci.example/9";
  assert.equal(failedAt({ ...week, last: { ...week.last, url } }), url);
  const lastNight = { ...week, last: { ...week.last, url, run: 9 } };
  assert.equal(failedAt(lastNight), "/harbor/host/actions/runs/9");
  // The issue says both: where it failed last, and where that began.
  const body = new URL(
    issueAbout(lastNight, "https://githost.ai"),
    "https://githost.ai",
  ).searchParams.get("body");
  assert.equal(
    body,
    "`test` failed on `main`, at [b](https://githost.ai/harbor/host/commit/b). [What it said](https://githost.ai/harbor/host/actions/runs/9). The branch began failing at [a](https://githost.ai/harbor/host/commit/a).\n\nFind out why, and get `main` passing again.",
  );
  assert.equal(failedWhen({ ...week, last: { ...last, at: null } }), 1);
  assert.equal(failsLonger(week), false);
  assert.equal(failsLonger({ ...week, last: { ...last, at: 7 * day } }), true);
  const repo = (name: string, again: "no" | null, on: unknown) =>
    ({
      repoId: 1,
      name,
      ownerLogin: "harbor",
      defaultBranch: "main",
      checks: {
        state: "failing",
        since: 1,
        commit: "a",
        check: null,
        newer: null,
        on,
        last: { ...last, again },
      },
    }) as never;
  assert.deepEqual(
    failingOf([
      repo("may-be-fixed", "no", null),
      repo("certain", null, { number: 7, title: "Fix it", isPull: false }),
    ]).map((f) => f.repo),
    ["harbor/certain", "harbor/may-be-fixed"],
  );
});

void test("what else failed is said beside the check that's named, by name where it's one, and in the issue about it", () => {
  const one = failing("harbor/host", 1);
  const others = (count: number, names: readonly string[]) => ({
    ...one,
    others: { count, names, running: false },
  });
  assert.equal(othersSaid(one), "");
  assert.equal(othersSaid(others(1, ["gate"])), " and gate");
  // Another workflow's job by the same name.
  const same = others(1, ["test"]);
  assert.equal(othersSaid(same), " and 1 other check");
  assert.match(
    issueOf(same, "https://githost.ai").body,
    / Also failing: 1 more by that name\./,
  );
  const many = others(4, ["gate", "b", "c"]);
  assert.equal(othersSaid(many), " and 4 other checks");
  const { body } = issueOf(many, "https://githost.ai");
  assert.match(body, /\)\. Also failing: `gate`, `b`, `c`, and 1 more\./);
  assert.doesNotMatch(issueOf(one, "https://githost.ai").body, /Also failing/);
});

void test("one that its lead left stopped says whose it was, and one that's anybody else's doesn't", () => {
  // The hour a lead has is up at SINCE + 1 h, and the answer is as of 5 PM.
  const left = (why: string, by: string | null, since = SINCE) =>
    troublesOf(
      needs(
        [group(why, 1)],
        [
          agent("harbor/scout", why, {
            started_by: by === null ? null : bot(by),
            since,
          }),
        ],
      ),
      "mara",
      when,
    )[0];
  assert.equal(
    left("machine-lost", "harbor/lead")?.detail,
    "lead, which started it, hasn't put it right. The computer stopped answering.",
  );
  // Sooner, it's theirs because it hasn't heard them, and its lead has had no time.
  assert.equal(
    left("machine-lost", "harbor/lead", "2026-12-18T16:59:00Z")?.detail,
    "It hasn't read your message. The computer stopped answering.",
  );
  for (const said of [
    left("machine-lost", null),
    left("no-key", "harbor/lead"),
  ])
    assert.doesNotMatch(said?.detail ?? "", /hasn't put it right/);
});

void test("one that never started says its computer was off, and offers the start again", () => {
  const [off] = troublesOf(one("harbor/scout", "never-taken"), "mara", when);
  assert.equal(off!.title, "scout couldn't start: its computer was off");
  assert.equal(off!.detail, "Once that's on, start scout again.");
  assert.deepEqual(off!.act, { kind: "restart", agent: "harbor/scout" });
  const [full] = troublesOf(one("harbor/scout", "no-machine"), "mara", when);
  assert.equal(full!.title, "scout couldn't start: no computer was free");
  assert.equal(full!.detail, "Start it again.");
  assert.deepEqual(full!.act, { kind: "restart", agent: "harbor/scout" });
  // Two that waited for different computers: the list has each.
  const [two] = troublesOf(needs([group("never-taken", 2)], []), "mara", when);
  assert.equal(two!.title, "2 agents couldn't start: their computers were off");
  assert.equal(two!.detail, "Once those are on, start them again.");
  assert.deepEqual(two!.act, { kind: "agents" });
});

void test("a refused key says what's true of the agents it stopped, and where a new one is saved", () => {
  const [t] = troublesOf(one("harbor/scout", "key-refused"), "mara", when);
  assert.equal(t!.title, "Claude refused the key or sign-in of scout");
  assert.match(
    t!.detail!,
    /^Save a new one\. If the agent was working, it goes on by itself/,
  );
  assert.deepEqual(t!.act, { kind: "key", org: "harbor" });
  const [own] = troublesOf(
    needs([group("key-refused", 3, { owner: "mara" })]),
    "mara",
    when,
  );
  assert.equal(own!.title, "Claude refused the key or sign-in of 3 agents");
  assert.deepEqual(own!.act, { kind: "key", org: null });
  // In two organizations there are two places to save one, so neither is offered as the one.
  const [both] = troublesOf(
    needs([group("key-refused", 2, { owner: null })]),
    "mara",
    when,
  );
  assert.deepEqual(both!.act, { kind: "agents" });
});

void test("one that waits for the reader leads, and none is said to be free of it (githost#388)", () => {
  const says = (names: (string | null)[], over = {}) =>
    say(needs([]), null, waiting(names, over));
  assert.equal(says(["scout"]), "scout is waiting for you.|");
  assert.equal(
    says(["scout", "lead"]),
    "2 of your agents are waiting for you.|",
  );
  assert.equal(
    says(["scout", "tide"], { yours: false }),
    "2 agents are waiting for you.|",
  );
  // Only the first of many are named to Home, and the line counts the rest too (githost#1124).
  assert.equal(
    says(["scout", "lead"], { unnamed: 19 }),
    "21 of your agents are waiting for you.|",
  );
  assert.equal(says(["scout"], { whole: false }), "scout is waiting for you.|");
  assert.equal(
    say(needs([group("budget", 2)]), null, waiting(["scout"])),
    "2 agents are out of budget.|scout is waiting for you.",
  );
  // With a review or a person's question among them, it counts what the list holds.
  const mixed = { agents: false, yours: false };
  assert.equal(
    says(["scout", "nora", null], mixed),
    "3 things are waiting for you.|",
  );
  assert.equal(
    says(["scout", "nora"], { ...mixed, whole: false }),
    "At least 2 things are waiting for you.|",
  );
  assert.equal(says([null], mixed), "One thing is waiting for you.|");
});

void test("what's ready to use is said beside who waits, and then nothing of the rest (githost#157)", () => {
  const says = (names: (string | null)[], tries: number, over = {}) => {
    const a = answerOf({
      needs: needs([]),
      spend: spend(WEEK, 2),
      troubles: [],
      anyAgents: true,
      tries,
      ...waiting(names, over),
    });
    assert.ok(`${a.lead} ${a.rest}`.includes(a.tries));
    return `${a.lead}|${a.rest}`;
  };
  const mixed = { agents: false, yours: false, whole: false };
  assert.equal(
    says(["scout", "nora", null], 1, mixed),
    "At least 3 things are waiting for you, and 1 is ready to use.|",
  );
  assert.equal(
    says(["scout"], 2),
    "scout is waiting for you, and 2 things are ready to use.|",
  );
  assert.equal(says([], 1), "1 thing is ready to use.|");
  assert.equal(
    say(needs([group("budget", 2)]), null, { ...waiting([]), tries: 3 }),
    "2 agents are out of budget.|3 things are ready to use.",
  );
});

void test("a sign-in saved for Remote Control is the reader's own to save again, and only for their own agent", () => {
  const act = (owner: string) => {
    const [t] = troublesOf(
      one("harbor/scout", "sign-in-refused", { owner }),
      "mara",
      when,
    );
    assert.equal(
      t!.title,
      "scout can't use the Claude sign-in saved for Remote Control",
    );
    assert.match(t!.detail!, /^Save a new one\./);
    return t!.act?.kind;
  };
  assert.equal(act("mara"), "sign-in");
  assert.equal(act("harbor"), "agents");
});

void test("one of the reader's own stays theirs to fund beside one that waits for a stopped lead", () => {
  const lead = bot("cloud");
  const said = troublesOf(
    needs(
      [group("budget", 1, { yours: true }), group("budget", 1, { lead })],
      [agent("scout", "budget"), agent("pool", "budget", { lead })],
    ),
    "mara",
    when,
  );
  assert.deepEqual(
    said.map((t) => [t.title, t.act?.kind]),
    [
      ["cloud is stopped, and pool is waiting for cloud", "agents"],
      ["scout is out of budget", "fund"],
    ],
  );
});

void test("a lead that waits for a lead is one line about the one at the top", () => {
  const [top, mid] = [bot("lead"), bot("cloud")];
  const said = troublesOf(
    needs(
      [
        group("late", 1, { need: "unheard" }),
        group("turn-refused", 1, { lead: top }),
        group("budget", 1, { lead: mid }),
      ],
      [
        agent("cloud", "turn-refused", { lead: top }),
        agent("pool", "budget", { lead: mid }),
        agent("lead", "late", { need: "unheard" }),
      ],
    ),
    "mara",
    when,
  );
  assert.deepEqual(
    said.map((t) => [t.title, t.act?.kind]),
    [
      [
        "lead isn't getting messages, and 2 agents are waiting for lead",
        "renew",
      ],
    ],
  );
});

void test("what a press would show is said: the kinds of entry, and how many agents in each", () => {
  const more = troublesOf(
    needs([
      group("recent", 5, { need: "unheard" }),
      group("limit", 2, { need: "waits" }),
      group("disk-full", 1),
    ]),
    "mara",
    when,
  );
  assert.equal(
    moreWords(more),
    "Also: 1 more thing wrong, 5 agents not getting messages, 2 waiting for a limit",
  );
  assert.equal(
    moreWords(more.filter((t) => t.kind === "waits")),
    "Also: 2 agents waiting for a limit",
  );
});

void test("one entry past the first three is shown with them, and two or more fold", () => {
  const some = (n: number) =>
    troublesOf(
      needs(
        ["disk-full", "machine-lost", "no-machine", "never-taken", "no-key"]
          .slice(0, n)
          .map((why) => group(why, 1)),
      ),
      "mara",
      when,
    );
  const counts = (n: number) => foldedOf(some(n)).map((l) => l.length);
  assert.deepEqual(counts(3), [3, 0]);
  assert.deepEqual(counts(4), [4, 0]);
  assert.deepEqual(counts(5), [3, 2]);
});

void test("a list of one need says what Home's entry says, whoever could put it right, and leaves out those that wait for a lead", () => {
  const unheard = { need: "unheard" as const };
  const some = needs(
    [
      group("late", 6, { ...unheard, owner: "harbor" }),
      group("late", 2, { ...unheard, owner: "tides" }),
      group("budget", 3, { yours: true }),
      group("budget", 4, { lead: bot("harbor/lead") }),
      group("budget", 1, { about: bot("harbor/scout") }),
      group(null, 2, { need: "asks" }),
    ],
    [agent("harbor/pack-upkeep", "late", unheard)],
  );
  const say = (need: string, why: string | null = null) =>
    needSaid(some, { need, why }, "mara", when);
  assert.deepEqual(
    [say("unheard", "late")?.title, say("unheard", "late")?.count],
    ["8 agents aren't getting messages", 8],
  );
  assert.equal(say("stuck", "budget")?.title, "4 agents are out of budget");
  // Two could put it right, so neither is named.
  assert.doesNotMatch(say("stuck", "budget")?.detail ?? "", /comes from/);
  assert.equal(say("asks"), undefined);
  assert.equal(say("stuck", "budget")?.at, null);
  assert.equal(say("stuck", "credential"), undefined);
  assert.equal(say("nonsense"), undefined);
});

void test("a list of agents stopped by one computer leads to it, whoever's they are; by two, to neither", () => {
  const on = (id: string, n: number) =>
    group("credential", n, {
      machine: { id, owner: null },
      about: bot(`harbor/${String(n)}`),
    });
  const at = (...groups: Group[]) =>
    needSaid(needs(groups), { need: "stuck", why: "credential" }, "mara", when)
      ?.at;
  assert.deepEqual(at(on("r1", 1)), { kind: "computer", id: "r1", org: null });
  assert.deepEqual(at(on("r1", 2), on("r1", 3)), {
    kind: "computer",
    id: "r1",
    org: null,
  });
  assert.equal(at(on("r1", 2), on("r2", 3)), null);
});

void test("agents whose computer was removed lead to the list that says why, as it has no page anymore (githost#1156)", () => {
  const said = needSaid(
    needs([
      group("computer-removed", 2, { machine: { id: "r1", owner: null } }),
    ]),
    { need: "stuck", why: "computer-removed" },
    "mara",
    when,
  );
  assert.deepEqual(said?.at, { kind: "computers", id: "r1", org: null });
  assert.match(said.detail ?? "", /turning it on won't bring them back/);
});

void test("an agent in a window githost can't open is said to read its words only once that's open (githost#981)", () => {
  const idle = { need: "idle" as const };
  const detail = (...windows: Agent["window"][]) =>
    troublesOf(
      needs(
        [group(null, windows.length, idle)],
        windows.map((window, i) =>
          agent(`mara/reef-${String(i)}`, null, { ...idle, window }),
        ),
      ),
      "mara",
      when,
    )[0]?.detail;
  const mine = { yours: true, owner: "mara", computer: "reef-laptop" };
  const monas = { yours: false, owner: "mona", computer: null };
  assert.equal(
    detail(mine),
    "Its goal is still open. githost can't hear from Claude Code on reef-laptop. Open it there: what you write to reef-0 waits until then.",
  );
  assert.equal(
    detail(monas),
    "Its goal is still open. githost can't hear from Claude Code on mona's computer. What you write to reef-0 waits until it's open there.",
  );
  assert.match(
    detail({ ...monas, owner: null }) ?? "",
    /on somebody else's computer\./,
  );
  assert.match(detail(null) ?? "", /^Its goal is still open\. Look at/);
  assert.match(detail(mine, monas) ?? "", /on their computers: what you write/);
  assert.match(detail(mine, null) ?? "", /One is on a computer where/);
});

void test("one started with no way to use Claude is given one, never started again (githost#1194)", () => {
  const [t] = troublesOf(one("harbor/scout", "no-way-to-run"), "mara", when);
  assert.equal(t!.title, "scout can't start yet: it has no way to use Claude");
  assert.equal(
    t!.detail,
    "A computer, a codespace or an API key will do. Then scout starts by itself.",
  );
  assert.deepEqual(t!.act, { kind: "give-way", agent: "harbor/scout" });
  const [many] = troublesOf(needs([group("no-way-to-run", 3)]), "mara", when);
  assert.equal(
    many!.title,
    "3 agents can't start yet: they have no way to use Claude",
  );
  assert.deepEqual(many!.act, { kind: "agents" });
});

void test("every cause that needs somebody is said, for one agent and for several", () => {
  for (const cause of CAUSES) {
    if (causeRow(cause).asked) continue;
    const [t] = troublesOf(one("harbor/scout", cause), "mara", when);
    const [many] = troublesOf(needs([group(cause, 3)]), "mara", when);
    for (const title of [t!.title, many!.title])
      assert.doesNotMatch(title, /can't go on$/, cause);
  }
});

void test("whether anything is moving is said after who waits, and never that none is stuck (githost#157)", () => {
  const says = (
    working: number,
    not: number,
    {
      names = [],
      ...more
    }: {
      names?: string[];
      name?: string;
      last?: null;
      quiet?: true;
      all?: false;
      team?: "working" | "still" | "unknown";
      others?: false;
    } = {},
  ) =>
    say(needs([]), null, {
      ...waiting(names),
      moving: {
        working,
        not,
        last: "20 minutes ago",
        name: null,
        quiet: false,
        all: true,
        team: null,
        others: true,
        ...more,
      },
    });
  assert.equal(says(3, 2), "3 of your agents are working now, and 2 aren't.|");
  assert.equal(says(1, 1), "1 of your agents is working now, and 1 isn't.|");
  assert.equal(says(5, 0), "All 5 of your agents are working now.|");
  const still = "None of your agents is working now.|";
  assert.equal(says(0, 2), `${still}The last one stopped 20 minutes ago.`);
  assert.equal(says(0, 2, { last: null }), still);
  const name = "quayside";
  assert.equal(says(1, 0, { name }), "quayside is working now.|");
  assert.equal(
    says(0, 1, { name }),
    "quayside isn't working now.|It stopped 20 minutes ago.",
  );
  // With some that finished days ago, only how many work is counted.
  const quiet = true;
  assert.equal(says(1, 1, { quiet }), "1 of your agents is working now.|");
  assert.equal(
    says(0, 1, { quiet, name }),
    `${still}The last one stopped 20 minutes ago.`,
  );
  assert.equal(says(0, 0, { quiet, last: null }), still);
  // Where those they lead started others, it says only what it read, and of whom.
  const all = false;
  assert.equal(says(1, 0, { all, name }), "quayside is working now.|");
  assert.equal(
    says(0, 1, { all, name }),
    `quayside isn't working now.|It stopped 20 minutes ago.`,
  );
  assert.equal(
    says(1, 2, { all }),
    "Of the 3 you lead yourself, 1 is working now.|",
  );
  assert.equal(
    says(2, 2, { all, quiet }),
    "Of those you lead yourself, 2 are working now.|",
  );
  assert.equal(
    says(0, 2, { all, last: null }),
    "None of those you lead yourself is working now.|",
  );
  assert.equal(
    says(0, 0, { all, last: null }),
    "Here's how your agents stand.|",
  );
  // A lead rests while its team works: "it stopped" alone would say that everything had.
  for (const [team, one, several] of [
    ["working", "but agents it started are", "but agents they started are"],
    [
      "unknown",
      "but agents it started may be",
      "but agents they started may be",
    ],
    [
      "still",
      "and neither is any agent it started",
      "and neither is any agent they started",
    ],
  ] as const) {
    assert.equal(
      says(0, 1, { all, name, team }),
      `quayside isn't working now, ${one}.|${team === "still" ? "" : "See the team."}`,
    );
    assert.equal(
      says(0, 2, { all, team }),
      `None of those you lead yourself is working now, ${several}.|${team === "still" ? "" : "See their teams."}`,
    );
  }
  // The team of one left out for being still a day: nobody on Home to name.
  assert.equal(
    says(0, 0, { all, quiet: true, team: "working" }),
    "None of those you lead yourself is working now, but agents they started are.|See their teams.",
  );
  // Beside one that waits, the same of the others.
  const names = ["scout"];
  const waits = "scout is waiting for you.|";
  assert.equal(
    says(2, 1, { names }),
    `${waits}Of the others, 2 are working now, and 1 isn't.`,
  );
  assert.equal(
    says(0, 1, { names }),
    `${waits}The other one isn't working now.`,
  );
  assert.equal(
    says(0, 3, { names }),
    `${waits}None of the others is working now.`,
  );
  assert.equal(says(3, 0, { names }), `${waits}The others are working now.`);
  assert.equal(
    says(1, 0, { names, quiet }),
    `${waits}Of the others, 1 is working now.`,
  );
  assert.equal(
    says(0, 1, { names, all, name }),
    `${waits}quayside isn't working now.`,
  );
  assert.equal(
    says(1, 1, { names, all }),
    `${waits}Of the 2 others you lead yourself, 1 is working now.`,
  );
  // Beside a question that no agent asks, such as whose a computer is, they aren't "the others" (githost#981).
  const beside = (working: number, not: number, more = {}): string =>
    says(working, not, { names, others: false, ...more });
  assert.equal(beside(0, 1, { name }), `${waits}quayside isn't working now.`);
  assert.equal(
    beside(2, 1),
    `${waits}Of your agents, 2 are working now, and 1 isn't.`,
  );
  assert.equal(beside(3, 0), `${waits}Your agents are working now.`);
  assert.equal(beside(0, 3), `${waits}None of your agents is working now.`);
  assert.equal(
    beside(2, 1, { all }),
    `${waits}Of the 3 you lead yourself, 2 are working now.`,
  );
});

void test("one whose goal was closed since isn't counted as gone wrong, and the rest are (githost#1094)", () => {
  const idle = (login: string) => agent(login, null, { need: "idle" });
  const a = idle("ada/keeper");
  const b = idle("ada/scout");
  const both = needs([group(null, 2, { need: "idle" })], [a, b]);
  assert.equal(lessOver(both, new Set()), both);
  const one = lessOver(both, new Set([a.agent.id]));
  assert.deepEqual(one.agents, [b]);
  assert.equal(one.idle_count, 1);
  assert.equal(
    troublesOf(one, "ada", String)[0]?.title,
    "scout stopped, and waits for you to check",
  );
  const none = lessOver(both, new Set([a.agent.id, b.agent.id]));
  assert.deepEqual(none.groups, []);
  // What stopped one for another reason still does.
  const spent = needs([group("budget", 1)], [agent("ada/keeper", "budget")]);
  assert.equal(lessOver(spent, new Set([a.agent.id])), spent);
});

void test("whoever reads only the first line hears who they wrote to last, and what a merge left them (githost#1067, githost#1084)", () => {
  const says = (over: Partial<Parameters<typeof answerOf>[0]>) => {
    const a = answerOf({
      needs: needs([]),
      spend: spend(WEEK, 2),
      troubles: [],
      anyAgents: true,
      ...over,
    });
    assert.ok(`${a.lead} ${a.rest}`.includes(a.written));
    assert.ok(`${a.lead} ${a.rest}`.includes(a.left));
    return `${a.lead}|${a.rest}`;
  };
  assert.equal(
    says({ written: [{ name: "keeper", then: null }] }),
    "keeper hasn't finished, and you wrote to it last.|",
  );
  assert.equal(
    says({
      written: [
        { name: "keeper", then: null },
        { name: "scout", then: "read" },
      ],
    }),
    "2 of your agents haven't finished, and you wrote to them last.|",
  );
  // One that's the reader's turn isn't hidden behind one that isn't.
  assert.equal(
    says({
      written: [
        { name: "keeper", then: null },
        { name: "scout", then: "but" },
        { name: "cleaner", then: "read" },
      ],
    }),
    "scout read what you wrote, and rests until you write to it again.|",
  );
  // Whose turn it is: only where nothing but the reader's next word gets it going.
  assert.equal(
    says({ written: [{ name: "keeper", then: "but" }] }),
    "keeper read what you wrote, and rests until you write to it again.|",
  );
  assert.equal(
    says({
      written: [
        { name: "keeper", then: "but" },
        { name: "scout", then: "but" },
      ],
    }),
    "2 of your agents read what you wrote, and rest until you write to them again.|",
  );
  // One that wrote to them and stopped rests on their word as much, and leads what's left to do (githost#1129).
  assert.equal(
    says({ written: [{ name: "scout", then: "wrote" }], left: ["cleaner"] }),
    "scout wrote to you, and rests until you write to it.|cleaner finished, and left you something to do.",
  );
  assert.equal(
    says({
      written: [
        { name: "keeper", then: "wrote" },
        { name: "scout", then: "wrote" },
      ],
    }),
    "2 of your agents wrote to you, and rest until you write to them.|",
  );
  assert.equal(
    says({
      written: [
        { name: "keeper", then: "but" },
        { name: "scout", then: "wrote" },
      ],
    }),
    "2 of your agents rest until you write to them.|",
  );
  assert.equal(
    says({ written: [{ name: "keeper", then: "read" }] }),
    "keeper read what you wrote, and its goal isn't done yet.|",
  );
  // The only one there is: there are no others to speak of.
  const only = {
    working: 0,
    not: 1,
    name: "keeper",
    last: null,
    all: true,
    quiet: false,
    team: null,
    others: true,
  };
  assert.equal(
    says({ written: [{ name: "keeper", then: null }], moving: only }),
    "keeper hasn't finished, and you wrote to it last.|",
  );
  // What they wrote is in, and it hasn't gone on: whether there's anything to do, and never that it "isn't working now"
  // (githost#1089).
  const to = (
    name: string,
    next: "offline" | "soon" | "late",
    onGithost = false,
  ) => ({
    name,
    next,
    computer: "its computer, cedar,",
    onGithost,
  });
  assert.equal(
    says({ answered: [to("keeper", "soon")], moving: only }),
    "You wrote back to keeper, and it goes on by itself, unless its computer is off.|",
  );
  assert.equal(
    says({ answered: [to("keeper", "offline")], moving: only }),
    "You wrote back to keeper, and it goes on once its computer, cedar, is back.|",
  );
  assert.equal(
    says({ answered: [to("keeper", "late")], moving: only }),
    "You wrote back to keeper, and it hasn't gone on yet. Its computer may be off.|",
  );
  // On githost's own machine, nobody is sent looking for a computer.
  assert.equal(
    says({ answered: [to("keeper", "soon", true)], moving: only }),
    "You wrote back to keeper, and it goes on by itself.|",
  );
  assert.equal(
    says({ answered: [to("keeper", "late", true)], moving: only }),
    "You wrote back to keeper, and it hasn't gone on yet. Write to it if it stays that way.|",
  );
  assert.equal(
    says({ answered: [to("keeper", "soon", true), to("scout", "soon", true)] }),
    `You wrote back to 2 of your agents, and they go on by themselves.|`,
  );
  assert.equal(
    says({ answered: [to("keeper", "soon", true), to("scout", "soon")] }),
    `You wrote back to 2 of your agents, and they go on by themselves, unless a computer one runs on is off.|`,
  );
  assert.equal(
    says({ answered: [to("keeper", "soon"), to("scout", "soon")] }),
    `You wrote back to 2 of your agents, and they go on by themselves, unless their computers are off.|`,
  );
  assert.equal(
    says({ answered: [to("keeper", "soon"), to("scout", "late")] }),
    `You wrote back to 2 of your agents.|`,
  );
  assert.equal(
    says({ answered: [to("keeper", "late")], ...waiting(["scout"]) }),
    says(waiting(["scout"])),
  );
  // Beside what waits for them, or has gone wrong, nobody thinks there's nothing to do: the rows say it.
  const both = {
    written: [{ name: "keeper", then: "but" as const }],
    left: ["cleaner"],
  };
  assert.equal(
    says({ ...both, ...waiting(["scout"]) }),
    says(waiting(["scout"])),
  );
  assert.equal(
    say(needs([group("budget", 2)]), null, both),
    "2 agents are out of budget.|",
  );
  // But one that wrote and rests on them is held up too, and says more than that the others aren't at work (githost#1129).
  const wrote = { written: [{ name: "keeper", then: "wrote" as const }] };
  assert.equal(
    says({ ...wrote, ...waiting(["scout"]), moving: only }),
    "scout is waiting for you.|keeper also wrote to you, and rests until you write to it.",
  );
  assert.equal(
    say(needs([group("budget", 2)]), null, wrote),
    "2 agents are out of budget.|",
  );
  // Once what's theirs is named, who works is left to the rows.
  const three = { ...only, not: 3, name: null, last: "11 hours ago" };
  assert.equal(
    says({
      written: [{ name: "keeper", then: "but" }],
      left: ["cleaner", "scout", "buoy"],
      moving: three,
    }),
    "keeper read what you wrote, and rests until you write to it again.|cleaner and 2 more finished, and left you something to do.",
  );
  assert.ok(says({ moving: three }).includes("The last one stopped"));
  // What's left comes before that nobody waits, which alone reads as if there were nothing to do.
  assert.equal(
    says({ left: ["cleaner"] }),
    "cleaner finished, and left you something to do.|",
  );
  assert.equal(
    says({ left: ["cleaner", "scout"] }),
    "cleaner and scout finished, and left you something to do.|",
  );
});

void test("until there's a usual day, Spend's bars say what the last day with an amount came to (githost#388)", () => {
  const week = (...usd: readonly number[]) =>
    usd.map((n, i) => ({ date: `2026-12-${String(19 + i)}`, usd: n }));
  const shows = (n: number) => n >= 0.005;
  assert.deepEqual(lastSpent(week(0, 0, 0, 0, 1, 0.42, 0), shows), {
    usd: 0.42,
    when: "yesterday",
  });
  // December 22, 2026 is a Tuesday; what rounds to $0.00 is passed over.
  assert.deepEqual(lastSpent(week(0, 0, 0, 3, 0, 0.001, 0), shows), {
    usd: 3,
    when: "on Tuesday",
  });
  assert.equal(lastSpent(week(0, 0, 0, 0, 0, 0, 0), shows), null);
});
