// lib/account/stands.ts: an agent's own account as the facts its standing rests on, and the mark its pages show.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type AccountRead,
  accountFacts,
  standsHere,
  standsLabel,
} from "../src/lib/account/stands.ts";
import type { AgentSession, Budget, Usage } from "../src/lib/sessions.ts";

const NOW = 1_000;
/** A session that came up at 100, and has been in a turn or between two since `at`. */
const session = (over: Partial<AgentSession> = {}): AgentSession =>
  ({
    id: "s1",
    runner: "r1",
    place: "githost",
    state: "running",
    since: 100,
    endedAt: null,
    nativeId: "n1",
    deletedWith: null,
    message: null,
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
    usage: null,
    ...over,
  }) as AgentSession;
const usage = (
  activity: "working" | "idle",
  at: number,
  over: Partial<Usage> = {},
): Usage => ({
  activity,
  activitySince: at,
  reportedAt: at,
  waits: null,
  started: null,
  wakeAt: null,
  models: [],
  ...over,
});
const IN_TURN = session({ usage: usage("working", 300) });
const BETWEEN = session({ usage: usage("idle", 300) });

/** Ada's agent, on a goal of hers still being worked on, as she reads it. */
const read = (
  live: AgentSession | undefined,
  over: Partial<AccountRead> = {},
  budget: Budget | null = null,
): AccountRead => ({
  retired: null,
  revoked: false,
  unavailable: false,
  halt: null,
  personLeft: false,
  goal: { state: "working", setBy: "ada", since: 50 },
  resting: null,
  sessions: { live, newest: live, budget, waitsToStart: null },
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
const says = (a: AccountRead) => {
  const s = standsHere(a, NOW);
  return [standsLabel(s, a.viewer).label, s.since];
};
const IDLE = { state: "idle", setBy: "ada", since: 300 } as const;
const REFUSED = {
  cause: "turn-refused",
  why: "Claude refused its last turn",
  until: null,
  next: "restart",
  detail: null,
} as const;

void test("up isn't at work: between turns it says what its goal and its own work say", () => {
  assert.deepEqual(says(read(IN_TURN)), ["Working", 300]);
  assert.deepEqual(says(read(BETWEEN)), ["Resting", 300]);
  assert.deepEqual(says(read(BETWEEN, { goal: IDLE })), ["Goal not done", 300]);
  // It has had a turn since its goal went idle: counted from that turn's end, asleep since or not.
  const again = usage("idle", 700);
  assert.deepEqual(says(read(session({ usage: again }), { goal: IDLE })), [
    "Goal not done",
    700,
  ]);
  assert.deepEqual(
    says(
      read(session({ state: "asleep", since: 900, usage: again }), {
        goal: IDLE,
      }),
    ),
    ["Goal not done", 700],
  );
  assert.deepEqual(says(read(IN_TURN, { goal: IDLE })), ["Working", 300]);
  // Written to since, the page is waiting to see it go on.
  const written = read(BETWEEN, { goal: IDLE, writtenSince: true });
  assert.equal(says(written)[0], "Resting");
  // Just up, and nothing said of a turn yet.
  assert.deepEqual(says(read(session())), ["Working", 100]);
});

void test("a session that went with its codespace before it began didn't start; one that had begun ended (githost#983)", () => {
  const gone = session({
    state: "ended",
    endedAt: 400,
    endedWhy: "its codespace was deleted",
    stopCause: "codespace-deleted",
    deletedWith: { why: "person", at: 400, found: null },
  });
  const lastOf = (newest: AgentSession) =>
    read(undefined, {
      sessions: { live: undefined, newest, budget: null, waitsToStart: null },
    });
  assert.deepEqual(says(lastOf(gone)), ["Session ended", 400]);
  assert.deepEqual(says(lastOf({ ...gone, nativeId: null })), [
    "Didn't start",
    400,
  ]);
});

void test("what it waits for: a command by its own time, or whatever else its turn's end said", () => {
  const started = { count: 1, kind: "command", since: 280 } as const;
  const own = (over: Partial<Usage>) =>
    read(session({ usage: usage("idle", 300, { waits: "started", ...over }) }));
  assert.deepEqual(says(own({ started })), ["Running a command", 280]);
  assert.deepEqual(says(own({})), ["Waiting", 300]);
  // It only set a time to look again: nothing of its own is running.
  const timed = accountFacts(own({ wakeAt: 2_000 })).waits;
  assert.deepEqual(timed, {
    since: null,
    started: null,
    on: [],
    until: 2_000,
    who: null,
  });
  // Its goal isn't done, and it goes on as that ends. Two hours on, its plugin says that it rests on nothing.
  const server = { ...own({ started }), goal: IDLE };
  assert.deepEqual(says(server), ["Running a command", 280]);
  const idle = { kind: "idle", since: 300 } as const;
  assert.deepEqual(says({ ...server, resting: idle }), ["Goal not done", 300]);
  const review = {
    kind: "review",
    words: "for a review",
    from: null,
    pre: "",
    on: null,
    after: "",
    at: null,
    answerAt: null,
    awaited: null,
    question: null,
    wrote: null,
    told: null,
  };
  const resting = {
    kind: "waiting",
    clauses: [review],
    since: 300,
    asking: null,
    asked: null,
    wroteBack: null,
    reviewed: null,
  } as const;
  assert.equal(says(read(BETWEEN, { resting }))[0], "Waiting");
  const ines = { ...review, from: { text: "ines", href: "/ines" } };
  const reviewed = { ...resting, clauses: [ines] };
  assert.equal(
    says(read(BETWEEN, { resting: reviewed }))[0],
    "Waiting for ines",
  );
  // It can't go on without somebody's answer, until a turn has begun since.
  const asks = { ...resting, asking: "ada" };
  assert.deepEqual(says(read(BETWEEN, { resting: asks })), [
    "Waiting for you",
    300,
  ]);
  assert.equal(
    says(read(BETWEEN, { resting: asks, viewer: "ines" }))[0],
    "Waiting for ada",
  );
  const on = session({ usage: usage("working", 400) });
  assert.equal(says(read(on, { resting: asks }))[0], "Working");
});

void test("a hold is gone once a turn begins, so it never stands over an agent at work", () => {
  const refused = { ...REFUSED, at: 290 };
  assert.deepEqual(says(read({ ...BETWEEN, refused })), ["Can't go on", 290]);
  // Each thing its account can still say of the turn before, with this one begun.
  const over = [
    { refused },
    { asleepWhy: REFUSED },
    { wokeUnread: 2_000 },
  ] as const;
  for (const was of over)
    assert.equal(says(read({ ...IN_TURN, ...was }))[0], "Working");
});

void test("asleep, it says what's in its way, and what goes on by itself waits", () => {
  const asleep = (over: Partial<AgentSession>, a: Partial<AccountRead> = {}) =>
    says(read(session({ state: "asleep", since: 400, ...over }), a));
  assert.deepEqual(asleep({}), ["Resting", 400]);
  assert.deepEqual(asleep({ asleepWhy: REFUSED }), ["Can't go on", 400]);
  assert.deepEqual(asleep({ wokeUnread: 2_000 }), ["Waiting", 400]);
  assert.deepEqual(
    asleep({ asleepWhy: { ...REFUSED, cause: "limit", until: 2_000 } }),
    ["Out of Claude usage", 400],
  );
  const lost = { called: "studio", named: true, since: 400, movesAt: 2_000 };
  assert.deepEqual(asleep({}, { lost }), ["Waiting", 400]);
  // Nowhere to move it to, it goes on once its computer is back.
  const stays = { ...lost, movesAt: null };
  assert.deepEqual(asleep({}, { lost: stays }), ["Waiting", 400]);
});

void test("a spent budget, a question open in its session, and a start that waits", () => {
  const spent = { exhausted: true, exhaustedAt: 250 } as Budget;
  assert.deepEqual(says(read(BETWEEN, {}, spent)), ["Out of budget", 250]);
  const asking = { for: "permission prompt", since: 310 };
  assert.deepEqual(says(read({ ...IN_TURN, asking })), [
    "Waiting for you",
    310,
  ]);
  assert.equal(
    says(
      read({ ...IN_TURN, asking: { for: null, since: 310 } }, { viewer: "bo" }),
    )[0],
    "Waiting for ada",
  );
  const starting = session({ state: "starting" });
  assert.deepEqual(says(read(starting)), ["Starting", 100]);
  assert.equal(says(read({ ...starting, queued: true }))[0], "Waiting");
  const held = {
    words: { head: "", line: "" },
    yours: true,
    who: "ada",
    waitsOn: "somebody" as const,
    didnt: false,
  };
  assert.equal(says(read(starting, { held }))[0], "Waiting for you");
  const room = { ...held, yours: false, who: null, waitsOn: "itself" as const };
  assert.equal(says(read(starting, { held: room }))[0], "Waiting");
  // Access somebody else has to give back neither goes on by itself nor waits for its person.
  const access = { ...room, waitsOn: "access" as const };
  assert.equal(says(read(starting, { held: access }))[0], "Can't go on");
});

void test("a reader who isn't told gets what could be true, never a no", () => {
  const stranger = { viewer: "bo", sessions: null, goal: undefined } as const;
  const facts = accountFacts(read(undefined, stranger));
  assert.equal(facts.goal, undefined);
  assert.equal(facts.waits, undefined);
  assert.equal(
    says(read(undefined, { ...stranger, unavailable: true }))[0],
    "Not available",
  );
  assert.equal(says(read(BETWEEN, { goal: undefined }))[0], "Resting");
});

void test("with no session up: stopped, ended or never started", () => {
  const over = session({
    state: "ended",
    endedAt: 500,
    endedWhy: "stopped",
    stopCause: "stopped",
    endedBy: "ada",
  });
  const ended = (a: Partial<AccountRead>) =>
    says({
      ...read(undefined, a),
      sessions: {
        live: undefined,
        newest: over,
        budget: null,
        waitsToStart: null,
      },
    });
  assert.deepEqual(ended({}), ["Session ended", 500]);
  assert.deepEqual(ended({ halt: { at: 510 } }), ["Stopped", 510]);
  assert.equal(says(read(undefined, { neverRan: true }))[0], "Not started");
});
