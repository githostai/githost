// An agent's page reads how it stands from its own account (lib/account/stands.ts), and every list from the row its
// owner's home keeps (repo's tenant/listing/standing.ts). They're two readers of one agent, so each case here is one
// moment as both would hold it, and they say the same of it to each reader (githost/githost#981).
import assert from "node:assert/strict";
import { test } from "node:test";
import * as Row from "@githost/repo/listing-standing";
import { standingWords } from "@githost/lib/standing";
import { type AccountRead, standsHere } from "../src/lib/account/stands.ts";
import type { AgentSession, Budget, Usage } from "../src/lib/sessions.ts";

const NOW = 1_000_000;
const NAMES = ["ada", "ines", "bo"] as const;
type Name = (typeof NAMES)[number];
const ID: Readonly<Record<Name, number>> = { ada: 1, ines: 2, bo: 3 };

const usage = (
  activity: "working" | "idle",
  over: Partial<Usage> = {},
): Usage => ({
  activity,
  activitySince: 300,
  reportedAt: 300,
  waits: null,
  started: null,
  wakeAt: null,
  models: [],
  ...over,
});
const session = (over: Partial<AgentSession> = {}): AgentSession =>
  ({
    id: "s1",
    runner: "r1",
    place: "githost",
    state: "running",
    since: 100,
    endedAt: null,
    endedWhy: null,
    endedBy: null,
    stopCause: null,
    unheardSince: null,
    asleepWhy: null,
    refused: null,
    wokeUnread: null,
    restartFailed: null,
    queued: false,
    asking: null,
    usage: usage("idle"),
    ...over,
  }) as AgentSession;
const rest = (over: Partial<Row.Row["run"]> = {}): Row.Row["run"] => ({
  state: "running",
  since: 100,
  resting: 300,
  rests: { on: [], until: null, started: null },
  last: null,
  ...over,
});
const ASLEEP = { state: "asleep", since: 400 } as const;
const ASLEEP_RUN = rest({ ...ASLEEP, resting: null, rests: undefined });
const TURN = session({ usage: usage("working") });
const TURN_RUN = rest({ resting: null, rests: undefined });

/** Ada's agent on a goal of hers, between turns with nothing it waits on, as its account and its row have it. */
const account = (
  live: AgentSession | undefined,
  over: Partial<AccountRead> = {},
): AccountRead => ({
  retired: null,
  revoked: false,
  unavailable: false,
  halt: null,
  personLeft: false,
  goal: { state: "working", setBy: "ada", since: 50 },
  resting: null,
  sessions: { live, newest: live, budget: null, waitsToStart: null },
  neverRan: false,
  lost: null,
  held: null,
  wakingSince: null,
  writtenSince: undefined,
  teamWorks: undefined,
  unread: undefined,
  person: "ada",
  viewer: "ada",
  ...over,
});
const row = (over: Partial<Row.Row> = {}): Row.Row => ({
  revokedAt: null,
  retiredAt: null,
  run: rest(),
  asks: null,
  held: { state: "working", setBy: ID.ada, idleSince: null, claim: null },
  stop: null,
  incident: null,
  offline: null,
  ...over,
});

const goal = (state: "idle" | "says_done" | "done", since: number) => ({
  goal: { state, setBy: "ada", since },
});
const heldGoal = (
  state: "idle" | "says_done" | "done",
  at: number,
  idleSince: number | null = state === "idle" ? at : null,
): Pick<Row.Row, "held"> => ({
  held: {
    state,
    setBy: ID.ada,
    idleSince,
    claim: state === "says_done" ? { at } : null,
  },
});
const why = (cause: string, until: number | null = null) => ({
  cause,
  why: cause,
  until,
  next: "restart",
  detail: null,
});
const clause = (kind: string, from: Name | null = null) => ({
  kind,
  words: kind,
  from: from === null ? null : { text: from, href: `/${from}` },
  pre: "",
  on: null,
  after: "",
  at: null,
  answerAt: null,
  awaited: null,
  question: null,
  wrote: null,
  told: null,
});
const resting = (
  over: Partial<{
    clauses: ReturnType<typeof clause>[];
    asking: Name;
  }>,
) =>
  ({
    resting: {
      kind: "waiting",
      clauses: [],
      since: 300,
      asking: null,
      asked: null,
      wroteBack: null,
      reviewed: null,
      ...over,
    },
  }) as Partial<AccountRead>;
const start = (who: Name | null, waitsOn: "somebody" | "itself" | "access") =>
  ({
    held: {
      words: { head: "", line: "" },
      yours: who === "ada",
      who,
      waitsOn,
      didnt: false,
    },
  }) as Partial<AccountRead>;
const asks = (on: string, thing: string | null, at = 300) => ({
  asks: { account: ID.ada, at, on, thing },
});

/** One moment: what each reader has of it, and the label ada reads on both. */
const MOMENTS: Readonly<
  Record<string, readonly [AccountRead, Row.Row, string]>
> = {
  "in a turn": [account(TURN), row({ run: TURN_RUN }), "Working"],
  "in a turn, with its goal said to be idle": [
    account(TURN, goal("idle", 200)),
    row({ run: TURN_RUN, ...heldGoal("idle", 200) }),
    "Working",
  ],
  "between turns, with nothing it waits on": [
    account(session()),
    row(),
    "Resting",
  ],
  "its goal not done": [
    account(session(), goal("idle", 300)),
    row(heldGoal("idle", 300)),
    "Goal not done",
  ],
  "its goal not done, while an agent under it works": [
    account(session(), { ...goal("idle", 300), teamWorks: true }),
    row({ ...heldGoal("idle", 300), teamWorks: true }),
    "Goal not done",
  ],
  "in a turn on something else, with its goal unread": [
    account(TURN, { unread: true }),
    row({
      run: { ...TURN_RUN, session: "s1" },
      held: {
        state: "working",
        setBy: ID.ada,
        idleSince: null,
        claim: null,
        unreadIn: "s1",
      },
    }),
    "Working",
  ],
  "its goal not done, and ada wrote to it": [
    account(session(), { ...goal("idle", 300), writtenSince: true }),
    row(heldGoal("idle", 300, null)),
    "Resting",
  ],
  "its goal not done, and a time it set to look again": [
    account(
      session({ usage: usage("idle", { waits: "started", wakeAt: 900 }) }),
      {
        ...goal("idle", 200),
        ...resting({ clauses: [clause("wake")] }),
      },
    ),
    row({
      ...heldGoal("idle", 200),
      run: rest({ rests: { on: [], until: 900, started: null } }),
    }),
    "Waiting",
  ],
  "it says it's done": [
    account(session(), goal("says_done", 290)),
    row(heldGoal("says_done", 290)),
    "Waiting for you",
  ],
  "asleep with its goal done": [
    account(session(ASLEEP), goal("done", 290)),
    row({ run: ASLEEP_RUN, ...heldGoal("done", 290) }),
    "Resting",
  ],
  "a command it left running": [
    account(
      session({
        usage: usage("idle", {
          waits: "started",
          started: { count: 1, kind: "command", since: 280 },
        }),
      }),
    ),
    row({
      run: rest({
        rests: {
          on: [],
          until: null,
          started: { count: 1, kind: "command", since: 280 },
        },
      }),
    }),
    "Running a command",
  ],
  "a check it waits for": [
    account(session(), resting({ clauses: [clause("check")] })),
    row({
      run: rest({ rests: { on: ["check"], until: null, started: null } }),
    }),
    "Waiting",
  ],
  "a review of ines's it waits for": [
    account(session(), resting({ clauses: [clause("review", "ines")] })),
    row({
      run: rest({
        rests: { on: ["review"], until: null, started: null, who: ID.ines },
      }),
    }),
    "Waiting for ines",
  ],
  "its computer is offline, and it moves later": [
    account(session(ASLEEP), {
      lost: { called: "studio", named: true, since: 380, movesAt: NOW * 2 },
    }),
    row({ run: ASLEEP_RUN, offline: { since: 380 } }),
    "Waiting",
  ],
  "its computer is offline, with nowhere to move": [
    account(session(ASLEEP), {
      lost: { called: "studio", named: true, since: 380, movesAt: null },
    }),
    row({ run: ASLEEP_RUN, offline: { since: 380 } }),
    "Waiting",
  ],
  "githost tries again by itself": [
    account(
      session({
        ...ASLEEP,
        asleepWhy: why("secrets-unread", NOW * 2),
      } as never),
    ),
    row({
      run: ASLEEP_RUN,
      trying: { cause: "secrets-unread", since: 400, until: NOW * 2 },
    }),
    "Waiting",
  ],
  "it answered to somebody who has left the organization": [
    account(undefined, { personLeft: true }),
    row({
      run: rest({ state: "none", resting: null, rests: undefined }),
      creatorLeft: true,
    }),
    "Stopped",
  ],
  "it can't go on without ada's answer": [
    account(session(), resting({ asking: "ada" })),
    row(asks("message", null)),
    "Waiting for you",
  ],
  "a question open in its session": [
    account(session({ ...TURN, asking: { for: "Bash", since: 310 } })),
    row({ run: TURN_RUN, ...asks("session", null, 310) }),
    "Waiting for you",
  ],
  "Claude refused its last turn": [
    account(session({ ...ASLEEP, asleepWhy: why("turn-refused") } as never)),
    row({
      run: ASLEEP_RUN,
      incident: { cause: "turn-refused", since: 400, until: null },
    }),
    "Can't go on",
  ],
  "a limit that ends by itself": [
    account(session({ ...ASLEEP, asleepWhy: why("limit", NOW * 2) } as never)),
    row({
      run: ASLEEP_RUN,
      incident: { cause: "limit", since: 400, until: NOW * 2 },
    }),
    "Out of Claude usage",
  ],
  "a limit whose end is well past": [
    account(session({ ...ASLEEP, asleepWhy: why("limit", 500) } as never)),
    row({
      run: ASLEEP_RUN,
      incident: { cause: "limit", since: 400, until: 500 },
    }),
    "Out of Claude usage",
  ],
  "its budget is spent": [
    account(undefined, {
      sessions: {
        live: session(),
        newest: session(),
        budget: { exhausted: true, exhaustedAt: 350 } as Budget,
        waitsToStart: null,
      },
    }),
    row({ incident: { cause: "budget", since: 350, until: null } }),
    "Out of budget",
  ],
  "its session takes nothing it's sent": [
    account(session({ usage: null, unheardSince: 320 })),
    row({
      run: rest({
        state: "unheard",
        since: 320,
        resting: null,
        rests: undefined,
      }),
    }),
    "Not getting messages",
  ],
  "coming up": [
    account(session({ state: "starting", usage: null })),
    row({ run: rest({ state: "starting", resting: null, rests: undefined }) }),
    "Starting",
  ],
  "a start held on ada's computer, which is off": [
    account(session({ ...ASLEEP }), start("ada", "somebody")),
    row({ run: ASLEEP_RUN, ...asks("computer", "offline", 400) }),
    "Waiting for you",
  ],
  "a start held for room on its computer": [
    account(session({ ...ASLEEP }), start(null, "itself")),
    row({ run: ASLEEP_RUN, ...asks("computer", "full", 400) }),
    "Waiting",
  ],
  "a start held while its codespace is set up": [
    account(session({ ...ASLEEP }), start(null, "itself")),
    row({ run: ASLEEP_RUN, ...asks("codespace", "setup", 400) }),
    "Waiting",
  ],
  "a start held on a codespace its person may no longer open": [
    account(session({ ...ASLEEP }), start(null, "access")),
    row({ run: ASLEEP_RUN, ...asks("codespace", "access-ended", 400) }),
    "Can't go on",
  ],
  "asleep on a computer that's offline": [
    account(session({ ...ASLEEP }), {
      lost: { called: "studio", named: true, since: 350, movesAt: null },
      ...goal("idle", 300),
    }),
    row({
      run: ASLEEP_RUN,
      offline: { since: 350 },
      ...heldGoal("idle", 300),
    }),
    "Waiting",
  ],
  "it asked ada, and then its computer went offline": [
    account(session({ ...ASLEEP }), {
      lost: { called: "studio", named: true, since: 350, movesAt: null },
      ...resting({ asking: "ada" }),
    }),
    row({ run: ASLEEP_RUN, offline: { since: 350 }, ...asks("message", null) }),
    "Waiting for you",
  ],
  "githost wakes it again for what it has not read, its goal idle": [
    account(session({ ...ASLEEP, wokeUnread: NOW + 9 }), goal("idle", 300)),
    row({
      run: ASLEEP_RUN,
      trying: { cause: "unanswered", since: 400, until: NOW + 9 },
      ...heldGoal("idle", 300),
    }),
    "Waiting",
  ],
  "it waits for ada's review": [
    account(session(), resting({ clauses: [clause("review", "ada")] })),
    row({
      run: rest({
        rests: { on: ["review"], until: null, started: null, who: ID.ada },
      }),
    }),
    "Waiting for you",
  ],
  stopped: [
    account(undefined, { halt: { at: 500 } }),
    row({
      run: rest({ state: "none", resting: null, rests: undefined, last: "s1" }),
      stop: { at: 500 },
    }),
    "Stopped",
  ],
  "asked in a message, with no session ever": [
    account(undefined, { neverRan: true, ...resting({ asking: "ada" }) }),
    row({
      run: rest({
        state: "none",
        since: null,
        resting: null,
        rests: undefined,
      }),
      ...asks("message", null),
    }),
    "Waiting for you",
  ],
  "never started": [
    account(undefined, { neverRan: true }),
    row({
      run: rest({
        state: "none",
        since: null,
        resting: null,
        rests: undefined,
      }),
    }),
    "Not started",
  ],
  "started with no way to run": [
    account(undefined, {
      neverRan: true,
      sessions: {
        live: undefined,
        newest: undefined,
        budget: null,
        waitsToStart: 400,
      },
    }),
    row({
      run: rest({
        state: "none",
        since: null,
        resting: null,
        rests: undefined,
      }),
      trying: { cause: "no-way-to-run", since: 400, until: null },
    }),
    "Can't start yet",
  ],
  retired: [
    account(undefined, { retired: { at: 600 } }),
    row({ retiredAt: 600 }),
    "Retired",
  ],
};

/** The page as `reader` opens it: what a question open in its session asks is told only to whoever answers it. */
const asRead = (page: AccountRead, reader: Name): AccountRead => {
  const { sessions } = page;
  const live = sessions?.live;
  return sessions === null || live?.asking == null || reader === "ada"
    ? { ...page, viewer: reader }
    : {
        ...page,
        viewer: reader,
        sessions: {
          ...sessions,
          live: { ...live, asking: { ...live.asking, for: null } },
        },
      };
};

const nameOf = (id: number | null): string | null =>
  NAMES.find((n) => ID[n] === id) ?? null;

for (const [moment, [page, listed, label]] of Object.entries(MOMENTS))
  void test(`the page and the lists agree: ${moment}`, () => {
    // Whoever set its goal and answers for it, and a colleague who's told why it waits.
    for (const reader of ["ada", "bo"] as const) {
      const here = standsHere(asRead(page, reader), NOW);
      const there = Row.ofRow(listed, NOW);
      const both = [
        [standingWords(here, reader, here.who).label, here.need, here.who],
        [
          standingWords(there, ID[reader], nameOf(there.who)).label,
          there.need,
          nameOf(there.who),
        ],
      ] as const;
      assert.deepEqual(both[0], both[1], `${reader}: page, then list`);
      assert.deepEqual(
        [here.teamWorks, here.unread],
        [there.teamWorks, there.unread],
        `${reader}: its team, and what it has read`,
      );
      // A row isn't told when a turn began, and says no time of it rather than when the session came up.
      if (here.is === "working") assert.equal(there.since, null);
      else assert.equal(here.since, there.since, `${reader}: since when`);
      if (reader === "ada") assert.equal(both[0][0], label);
    }
  });

void test("a stranger reads the same from both where something keeps it from running", () => {
  const page = account(undefined, {
    viewer: "bo",
    sessions: null,
    goal: undefined,
    unavailable: true,
  });
  const listed = row({
    run: rest({ state: "none", since: null, resting: null, rests: undefined }),
    held: null,
    spendWithheld: true,
    unavailable: true,
  });
  for (const s of [standsHere(page, NOW), Row.ofRow(listed, NOW)])
    assert.equal(standingWords(s as never, null, null).label, "Not available");
});
