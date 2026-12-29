// What an agent's header says of one that's stopped (lib/account/agent-header.ts): who and when for a
// reader auth tells, and only that it isn't available for anyone else.

import assert from "node:assert/strict";
import { test } from "node:test";
import * as Ending from "@githost/auth/ending";
import { AGENT_IDS } from "@githost/directory/read";
import {
  tasksOf,
  timerOf,
  headerOf,
  askedOf,
  heldOf,
  restoreGives,
  tokenMaker,
  waitsFor,
  type HeaderRunner,
  type AgentHead,
  type HeaderFacts,
} from "../src/lib/account/agent-header.ts";
import { doingOf } from "../src/lib/account/answers.ts";
import { notHeard } from "../src/lib/account/agent-state.ts";
import type { AgentSession } from "../src/lib/sessions.ts";

const may = {} as HeaderFacts["may"];

/** Ada's agent as someone who can't read its sessions has it. */
const facts = (over: Partial<HeaderFacts>): HeaderFacts => ({
  agent: {
    id: 7,
    ownerId: 1,
    owner: "ada",
    ownerType: "User",
    name: "scout",
    login: "ada/scout",
  } as HeaderFacts["agent"],
  name: null,
  revoked: false,
  siteAdmin: false,
  creator: "ada",
  chain: ["ada"],
  personRevoked: false,
  may,
  uses: {
    through: null,
    keys: null,
    next: null,
    moreAccounts: false,
    claudeLogin: null,
  },
  goal: null,
  goalKnown: true,
  written: null,
  halt: null,
  unavailable: false,
  retired: null,
  resting: null,
  machineHeld: null,
  timer: null,
  tasks: null,
  lost: null,
  offline: null,
  window: null,
  neverRan: false,
  unbegun: false,
  afresh: false,
  stopped: null,
  sessions: null,
  ...over,
});

const seen = (over: Partial<HeaderFacts>) =>
  headerOf(
    facts(over),
    { id: 2, login: "ines" },
    { fundedAt: null, now: 9 },
    [],
  );

void test("says nothing of an agent whose sessions the viewer can't read, unless it's stopped", () => {
  assert.equal(seen({}).stateKnown, false);
  assert.equal(seen({}).stands, null);
  const head = seen({ unavailable: true });
  assert.equal(head.stateKnown, true);
  assert.equal(head.state.label, "Not available");
  assert.deepEqual(
    [head.state.by, head.state.at, head.state.why],
    [null, null, null],
  );
  assert.equal(waitsFor(head), "scout isn't available now, so it waits.");
});

void test("says who stopped it and when to whoever is told", () => {
  const head = seen({ halt: { at: 5, by: "ada" } });
  assert.deepEqual(
    [head.state.label, head.state.by, head.state.at],
    ["Stopped", "ada", 5],
  );
});

void test("a retired agent reads Retired, stopped or not", () => {
  assert.equal(
    seen({ unavailable: true, retired: { at: 3 } }).state.label,
    "Retired",
  );
});

/** Its last session, ended by ada at 1,000. */
const endedSession: AgentSession = {
  id: "s1",
  agent: "ada/scout",
  runner: "",
  harness: "claude-code",
  place: null,
  state: "ended",
  since: 500,
  startedAt: 500,
  startedBy: "ada",
  cause: null,
  goal: null,
  message: null,
  goalSetAt: null,
  goalSetBy: null,
  renews: null,
  nativeId: null,
  workdir: null,
  endedAt: 1_000,
  endedWhy: "stopped",
  stopCause: "stopped",
  deletedWith: null,
  endedBy: "ada",
  unheardSince: null,
  asleepWhy: null,
  wokeUnread: null,
  restartFailed: null,
  queued: false,
  wokenBy: null,
  wokenAt: null,
  wokenFrom: null,
  overflowed: null,
  role: null,
  usage: null,
  resumes: null,
  resumed: null,
  freshWhy: null,
  kept: null,
  remoteControl: false,
  model: null,
  effort: null,
  modelFrom: null,
  effortFrom: null,
  ran: null,
  remoteControlUrl: null,
  remoteControlLink: null,
  asking: null,
  setup: null,
  refused: null,
};

void test("one with no session waits for whoever it asked in a message, ended or never begun (githost#1017)", () => {
  const resting = {
    kind: "waiting",
    clauses: [],
    since: 5,
    asking: "ines",
    asked: null,
    wroteBack: null,
    reviewed: null,
  } as const;
  const having = (...sessions: AgentSession[]) =>
    seen({
      resting,
      neverRan: sessions.length === 0,
      sessions: {
        compact: { state: "none", since: null, session: null },
        live: undefined,
        sessions,
        budget: null,
        yourLogin: false,
        waitsToStart: null,
      },
    });
  for (const head of [having(), having(endedSession)])
    assert.deepEqual(
      [head.state.label, head.state.at, head.resting],
      ["Waiting for you", 5, resting],
    );
  // What somebody chose comes first.
  assert.equal(
    seen({ resting, halt: { at: 6, by: "ada" } }).state.label,
    "Stopped",
  );
});

/** That agent as ada sees it. */
const ended = () =>
  headerOf(
    facts({
      sessions: {
        sessions: [{ ...endedSession, nativeId: "n1" }],
        compact: { state: "none", since: null, session: null },
        live: undefined,
        budget: null,
        yourLogin: false,
        waitsToStart: null,
      },
    }),
    { id: 1, login: "ada" },
    { fundedAt: null, now: 3_000 },
    [],
  );

void test("written to while asleep, it reads Waking from the message's own time, before any wake is recorded", () => {
  const asleep: AgentSession = {
    ...endedSession,
    state: "asleep",
    since: 1_000,
    endedAt: null,
    endedWhy: null,
    wokenAt: null,
  };
  const at = (
    sentAt: number | null,
    runner = asleep.runner,
    wokenAt: number | null = null,
  ) =>
    headerOf(
      facts({
        sessions: {
          sessions: [{ ...asleep, runner, wokenAt }],
          compact: { state: "asleep", since: 1_000, session: "s1" },
          live: { ...asleep, runner, wokenAt },
          budget: null,
          yourLogin: false,
          waitsToStart: null,
        },
      }),
      { id: 1, login: "ada" },
      { fundedAt: null, now: 3_000, sentAt },
      [],
    ).state;
  assert.deepEqual([at(2_000).label, at(2_000).at], ["Waking", 2_000]);
  // Nor does the wake before this sleep, which its session still keeps, hide this one (githost#200).
  const again = at(2_000, asleep.runner, 500);
  assert.deepEqual([again.label, again.at], ["Waking", 2_000]);
  assert.equal(at(null, asleep.runner, 500).state, "done");
  // A message from before it fell asleep woke nothing, and none at all leaves it resting.
  assert.equal(at(900).state, "done");
  assert.equal(at(null).state, "done");
  // On a person's own machine with no runner, nothing wakes it: it says the message waits (githost#167).
  const there = at(2_000, "machine:0b5e2a4c");
  assert.equal(there.state, "done");
  assert.match(there.why ?? "", /What you send waits/);
});

void test("Fund… is offered to whoever may fund it, however their browser was signed in: a person, and an agent giving from its own budget", () => {
  const funds = (id: number, fund: boolean) =>
    headerOf(
      facts({
        may: { ...may, fund, give: false },
        sessions: {
          sessions: [endedSession],
          compact: { state: "none", since: null, session: null },
          live: undefined,
          budget: null,
          yourLogin: false,
          waitsToStart: null,
        },
      }),
      { id, login: "ada" },
      { fundedAt: null, now: 3_000 },
      [],
    ).canFund;
  assert.deepEqual(
    [funds(1, true), funds(AGENT_IDS + 1, true), funds(1, false)],
    [true, true, false],
  );
});

void test("an agent whose session she ended reads Session ended, and promises nothing more", () => {
  const head = ended();
  assert.deepEqual(
    [head.state.label, head.state.live, head.until],
    ["Session ended", false, null],
  );
});

void test("a window's session, once ended, waits for somebody to type there: no message brings it back (githost#818)", () => {
  const head = headerOf(
    facts({
      sessions: {
        sessions: [{ ...endedSession, runner: "machine:0b5e2a4c" }],
        compact: { state: "none", since: null, session: null },
        live: undefined,
        budget: null,
        yourLogin: false,
        waitsToStart: null,
      },
    }),
    { id: 1, login: "ada" },
    { fundedAt: null, now: 3_000 },
    [],
  );
  assert.equal(head.state.label, "Session ended");
  assert.equal(
    waitsFor(head),
    "scout's session has ended. It reads this once somebody types in its Claude Code window, or starts it.",
  );
  assert.equal(
    notHeard(head.state, 2_000),
    "Not read yet. It reads this once somebody types in its Claude Code window, or starts it.",
  );
  // One a runner had is gone on with by a message.
  assert.equal(ended().state.windowEnded, undefined);
});

void test("an agent whose codespace was deleted didn't fail, and waits for a press: no message starts it (githost#860)", () => {
  const deleted = { why: "person", at: 2, found: null } as const;
  const of = (
    stopCause: string,
    nativeId: string | null = "n1",
    resumes: string | null = null,
  ) =>
    headerOf(
      facts({
        sessions: {
          sessions: [
            {
              ...endedSession,
              nativeId,
              resumes,
              message: "Read the tide tables",
              endedWhy: "its codespace was deleted",
              stopCause,
              deletedWith: deleted,
            },
          ],
          compact: { state: "none", since: null, session: null },
          live: undefined,
          budget: null,
          yourLogin: false,
          waitsToStart: null,
        },
      }),
      { id: 1, login: "ada" },
      { fundedAt: null, now: 3_000 },
      [],
    );
  // Deleted under it, or after its session had ended there.
  for (const cause of ["codespace-deleted", "stopped"]) {
    const head = of(cause);
    assert.equal(head.state.label, "Session ended");
    assert.equal(head.state.next, "restart");
    assert.deepEqual(head.state.went, deleted);
    assert.equal(waitsFor(head), "scout reads this once it's started again.");
    assert.equal(
      notHeard(head.state, 2_000),
      "Not read yet. It reads this once it's started again.",
    );
    assert.equal(head.state.neverBegan, undefined);
  }
  // Before it began there, it had done nothing: what it was asked is kept for the next start (githost#983).
  const unbegun = of("codespace-deleted", null);
  assert.equal(unbegun.state.label, "Didn't start");
  assert.equal(unbegun.state.next, "restart");
  assert.deepEqual(unbegun.state.neverBegan, {
    asked: { words: "Read the tide tables", by: null, at: 500 },
  });
  // Unless it was to go on with an earlier conversation, which the next start still does.
  assert.equal(
    of("codespace-deleted", null, "s0").state.neverBegan?.goesOn,
    true,
  );
});

void test("writing wakes a resting agent for those it answers to, and for the rest once it has a budget (githost#902)", () => {
  const wakes = (login: string, budget: number | null) =>
    headerOf(
      facts({
        sessions: {
          sessions: [],
          compact: { state: "none", since: null, session: null },
          live: undefined,
          budget: {
            budget,
            spent: 0,
            allotted: 0,
            headroom: budget,
            exhausted: false,
            exhaustedAt: null,
            unpriced: [],
            low: null,
            spentBelow: 0,
            below: null,
          },
          yourLogin: false,
          waitsToStart: null,
        },
      }),
      { id: 2, login },
      { fundedAt: null, now: 9 },
      [],
    );
  const said = (login: string, budget: number | null) => {
    const head = wakes(login, budget);
    return waitsFor({
      ...head,
      stateKnown: true,
      state: { ...head.state, state: "done", why: null },
    });
  };
  const back = "scout is resting. This brings it back.";
  assert.equal(said("ada", null), back);
  assert.equal(said("ines", 20), back);
  assert.equal(
    said("ines", null),
    "scout is resting. It reads this in its next turn.",
  );
});

void test("its box says when it reads what's written: working, resting, and nothing it can't know", () => {
  const head = seen({});
  const at = (state: string, over: Partial<typeof head.state> = {}) =>
    waitsFor({
      ...head,
      stateKnown: true,
      state: { ...head.state, state, why: null, ...over },
    });
  assert.equal(at("running"), "scout reads this after the step it's on.");
  assert.equal(
    at("running", { begins: true }),
    "scout is starting. It reads this once it has.",
  );
  // ines doesn't have it answer to her, and it has no budget: her words wait for its next turn (githost#902).
  assert.equal(at("done"), "scout is resting. It reads this in its next turn.");
  assert.equal(at("starting"), "scout is waking. It reads this as it starts.");
  // Nothing taking its messages, though it runs.
  assert.equal(
    at("running", { unheard: 5 }),
    "scout isn't getting messages now, so it waits.",
  );
  // On a computer that's offline: nothing is read there until that's back or it moves (githost#926).
  for (const state of ["done", "starting", "running"])
    assert.equal(
      waitsFor({
        ...head,
        stateKnown: true,
        offline: { called: "laptop", named: true },
        state: { ...head.state, state, why: null },
      }),
      "scout's computer, laptop, is offline. scout reads this once laptop is back, or when it starts somewhere else.",
    );
  // To a reader who isn't told its name: whose it is (githost#994).
  assert.equal(
    waitsFor({
      ...head,
      stateKnown: true,
      offline: { called: "mona's computer", named: false },
      state: { ...head.state, state: "done", why: null },
    }),
    "mona's computer is offline. scout reads this once mona's computer is back, or when it starts somewhere else.",
  );
  // What was sent already says the same, whatever its session last said; and nothing of elsewhere for one kept there.
  const cut = headerOf(
    facts({ offline: { called: "laptop", named: true } }),
    { id: 1, login: "ada" },
    { fundedAt: null, now: 9 },
    [],
  );
  assert.deepEqual(cut.state.offline, { called: "laptop", elsewhere: true });
  assert.equal(
    notHeard(cut.state, 5),
    "Not read yet. It reads this once laptop is back, or when it starts somewhere else.",
  );
  assert.equal(
    notHeard(
      { ...cut.state, offline: { called: "laptop", elsewhere: false } },
      5,
    ),
    "Not read yet. It reads this once laptop is back.",
  );
  // Out of budget waits for money; out of Claude usage doesn't (githost#470).
  assert.equal(
    at("exhausted", { next: "fund" }),
    "scout reads it once it's funded.",
  );
  assert.equal(
    waitsFor({
      ...head,
      viewer: "ada",
      person: "grace",
      stateKnown: true,
      state: { ...head.state, state: "exhausted", next: "wait" },
    }),
    "scout reads it once its Claude usage is back.",
  );
  // Its own person's words have it try at once (githost#1049).
  assert.equal(
    waitsFor({
      ...head,
      viewer: "ada",
      person: "ada",
      stateKnown: true,
      state: { ...head.state, state: "exhausted", next: "wait" },
    }),
    "Once you send this, scout tries Claude again. If its usage isn't back yet, it reads this when it is.",
  );
  // Somebody ended its session: a message from whoever may start it does, and it spends from then on (githost#902).
  const ended = (over: Partial<typeof head>): string | null =>
    waitsFor({
      ...head,
      stateKnown: true,
      ...over,
      state: { ...head.state, state: "none", why: null, by: "ada" },
    });
  assert.equal(
    ended({ startsByWriting: true }),
    "scout's session has ended. Sending this starts it again.",
  );
  assert.equal(
    ended({ startsByWriting: false }),
    "scout reads this once it's started again.",
  );
  assert.equal(
    ended({
      startsByWriting: true,
      budget: {
        budget: 20,
        spent: 20,
        allotted: 0,
        headroom: 0,
        exhausted: true,
        exhaustedAt: 5,
        unpriced: [],
        low: null,
        spentBelow: 0,
        below: null,
      },
    }),
    "scout's budget is spent. It reads this once it's funded and started again.",
  );
  // Closed or cut off on its person's machine: the page says so, and nothing brings it back.
  assert.equal(at("done", { why: "Claude Code isn't open" }), null);
  assert.equal(waitsFor({ ...head, stateKnown: false }), null);
  // A start held for a machine is on no step: it reads what's sent as it starts.
  const held = {
    words: { head: "Waiting", line: "" },
    yours: true,
    who: "ada",
    waitsOn: "somebody" as const,
    didnt: false,
  };
  assert.equal(
    waitsFor({ ...head, stateKnown: true, held }),
    "scout reads this once it starts.",
  );
  assert.equal(
    waitsFor({ ...head, stateKnown: true, held: { ...held, didnt: true } }),
    "scout reads this when it's started again.",
  );
});

const laptop: HeaderRunner = {
  id: "r1",
  name: "laptop",
  kind: "local",
  online: false,
  cannotStart: null,
  capacity: 2,
  owner: "ada",
  sessions: [],
};

void test("a start queued on its person's own computer that's off waits for them, in settings-pages' words (githost#666)", () => {
  const queued: AgentSession = {
    ...endedSession,
    state: "starting",
    queued: false,
    runner: "r1",
    endedAt: null,
    endedWhy: null,
  };
  const mine = heldOf(queued, queued, [laptop], "ada");
  assert.ok(mine !== null);
  assert.equal(mine.yours, true);
  assert.equal(mine.didnt, false);
  assert.match(
    mine.words.line,
    /^Waiting for you to start laptop: wake it or turn it on/,
  );
  // To anyone else, it waits for the computer, not for them.
  assert.equal(heldOf(queued, queued, [laptop], "ben")?.yours, false);
  // Full: nobody's to answer.
  const full = heldOf(
    queued,
    queued,
    [{ ...laptop, online: true, sessions: [{}, {}] }],
    "ada",
  );
  assert.ok(full !== null);
  assert.equal(full.yours, false);
  assert.match(
    full.words.line,
    /^Waiting for room on laptop: 2 of 2 are running/,
  );
  assert.equal(full.elsewhere, undefined);
  // Its conversation there, which is why it waits: githost is offered in its place.
  const back = heldOf(
    { ...queued, resumes: "s0" },
    queued,
    [{ ...laptop, online: true, sessions: [{}, {}] }],
    "ada",
  );
  assert.equal(back?.elsewhere, "githost");
  assert.equal(
    back.words.line,
    "Waiting for room on laptop, where its conversation is: 2 of 2 are running. It starts by itself when another agent there finishes or has rested for a while.",
  );
  // On, with room, but no agent can start there: its person's to put right.
  const cannot = heldOf(
    queued,
    queued,
    [{ ...laptop, online: true, cannotStart: "claude-missing" }],
    "ada",
  );
  assert.equal(cannot?.yours, true);
  assert.equal(cannot.words.head, "Waiting for Claude Code on laptop");
  // On, with room: it's only starting.
  assert.equal(
    heldOf(queued, queued, [{ ...laptop, online: true }], "ada"),
    null,
  );
  // Taken and running: nothing held.
  assert.equal(
    heldOf({ ...queued, state: "running" }, queued, [laptop], "ada"),
    null,
  );
  // Asked for by a person, it waits however long that takes, and can be called off (githost/githost#1156).
  const lasts = heldOf(queued, queued, [laptop], "ada", true);
  assert.equal(lasts?.lasts, true);
  assert.match(lasts.words.line, /The agent starts by itself then, even days/);
});

void test("a start that wasn't wanted once its computer was back says why (githost/githost#1156)", () => {
  const dropped: AgentSession = {
    ...endedSession,
    runner: "r1",
    endedWhy: "failed: called off: its issue was closed while it waited",
    stopCause: "called-off",
    endedBy: null,
  };
  const { state } = headerOf(
    facts({
      sessions: {
        sessions: [dropped],
        compact: { state: "none", since: null, session: null },
        live: undefined,
        budget: null,
        yourLogin: false,
        waitsToStart: null,
      },
    }),
    { id: 1, login: "ada" },
    { fundedAt: null, now: 3_000 },
    [],
  );
  assert.equal(state.label, "Called off");
  assert.equal(
    notHeard(state, 2_000),
    "Not read, and it won't be unless you start it or write to it.",
  );
  assert.equal(
    state.why,
    "It wasn't started: its issue was closed while it waited",
  );
});

void test("a start nobody took within the deadline says it didn't start, and what to do (githost#666)", () => {
  const gaveUp: AgentSession = {
    ...endedSession,
    runner: "r1",
    endedWhy:
      "failed: never started: no runner took it, and laptop wasn't in touch",
    stopCause: "never-taken",
    endedBy: null,
  };
  const held = heldOf(undefined, gaveUp, [laptop], "ada");
  assert.ok(held !== null);
  assert.equal(held.didnt, true);
  assert.equal(held.words.head, "Didn't start");
  assert.match(
    held.words.line,
    /Start it again once you've turned laptop on\.$/,
  );
  // An ordinary end is no such thing.
  assert.equal(heldOf(undefined, endedSession, [laptop], "ada"), null);
});

void test("a start held on its person's codespace says what to do to them, and only that it waits to anyone else (githost/program#474)", () => {
  const starting: AgentSession = {
    ...endedSession,
    state: "starting",
    queued: false,
    runner: "cs1",
    endedAt: null,
    endedWhy: null,
  };
  const held = (
    reason:
      | "sign-in"
      | "runner"
      | "stopped"
      | "limit"
      | "access-ended"
      | "locked",
  ) => ({
    person: 1,
    on: "codespace" as const,
    reason,
    machine: { name: "ada-studio", displayName: "studio" },
    since: 5,
  });
  const hers = askedOf(starting, held("sign-in"), 1, "ada");
  assert.ok(hers !== null);
  assert.equal(hers.yours, true);
  assert.equal(
    hers.words.head,
    "Waiting for you to sign in to Claude in studio",
  );
  // Her codespace's name is linked to its page, where the sign-in is: named in the line it links.
  assert.deepEqual(hers.place, {
    name: "studio",
    href: "/codespaces/ada-studio?view=terminal",
  });
  assert.ok(hers.words.line.includes("studio"));
  assert.equal(
    askedOf(starting, held("runner"), 1, "ada")?.words.head,
    "Waiting for you to run githost-runner in studio",
  );
  assert.equal(
    askedOf({ ...starting, state: "asleep" }, held("stopped"), 1, "ada")?.words
      .head,
    "Waiting for you to let it go on in studio",
  );
  // A limit keeps it asleep: the page asks which only for her, whose it is.
  assert.equal(hers.limited, undefined);
  assert.equal(askedOf(starting, held("limit"), 1, "ada")?.limited, true);
  assert.equal(askedOf(starting, held("limit"), 2, "ada")?.limited, undefined);
  // Shut to her, asleep there: why, on its own page, and the press that opens it where one does (githost#851).
  const asleep = { ...starting, state: "asleep" as const };
  const locked = askedOf(asleep, held("locked"), 1, "ada");
  assert.equal(locked?.yours, true);
  assert.equal(locked.words.head, "Waiting for you to put studio back");
  assert.equal(locked.putBack?.name, "ada-studio");
  assert.equal(locked.place?.href, "/codespaces/ada-studio");
  const ended = askedOf(asleep, held("access-ended"), 1, "ada");
  assert.equal(ended?.yours, false);
  assert.match(ended.words.line, /your access to its repository ended/);
  assert.equal(ended.putBack, undefined);
  assert.equal(ended.place, undefined);
  const others = askedOf(asleep, held("locked"), 2, "ada");
  assert.equal(others?.putBack, undefined);
  assert.equal(others?.words.head, "Waiting");
  // Someone else above it, whom auth tells whom it waits on and not where: that, never the machine or why.
  const theirs = askedOf(
    starting,
    { ...held("sign-in"), machine: null },
    2,
    "ada",
  );
  assert.ok(theirs !== null);
  assert.equal(theirs.yours, false);
  assert.equal(theirs.words.head, "Waiting");
  assert.doesNotMatch(theirs.words.line, /studio|sign in/);
  assert.equal(theirs.place, undefined);
  // Told the machine anyway, it still says only that.
  assert.deepEqual(askedOf(starting, held("sign-in"), 2, "ada"), theirs);
  // With nothing live, nothing held.
  assert.equal(askedOf(undefined, held("sign-in"), 1, "ada"), null);
  // The header takes it where the runners say nothing.
  const sessions: HeaderFacts["sessions"] = {
    sessions: [starting],
    compact: { state: "starting", since: 5, session: starting.id },
    live: starting,
    budget: null,
    yourLogin: false,
    waitsToStart: null,
  };
  const head = headerOf(
    facts({ machineHeld: held("sign-in"), sessions }),
    { id: 1, login: "ada" },
    { fundedAt: null, now: 9 },
    [],
  );
  assert.equal(head.held?.yours, true);
  // And what's sent to it isn't said to be on its way: nothing is waking (githost#200).
  assert.deepEqual(head.state.held, { didnt: false });
  // Nor asleep in one that's shut, just woken (githost#851).
  for (const reason of ["access-ended", "locked"] as const) {
    const woken = { ...asleep, wokenAt: 8 };
    const shut = headerOf(
      facts({
        machineHeld: held(reason),
        sessions: {
          ...sessions,
          sessions: [woken],
          compact: { state: "asleep", since: 5, session: woken.id },
          live: woken,
        },
      }),
      { id: 1, login: "ada" },
      { fundedAt: null, now: 9 },
      [],
    );
    assert.equal(shut.held?.yours, reason === "locked");
    assert.deepEqual(shut.state.held, { didnt: false });
  }
});

void test("asleep on a computer that's off, its wake waits for as long as that takes (githost#932)", () => {
  const s: AgentSession = {
    ...endedSession,
    state: "asleep",
    since: 5,
    endedAt: null,
    endedWhy: null,
    stopCause: null,
  };
  const machineHeld = {
    person: 1,
    on: "computer" as const,
    reason: "offline" as const,
    machine: { name: "c1", displayName: "studio" },
    since: 5,
  };
  const of = (lost: HeaderFacts["lost"]) =>
    headerOf(
      facts({
        lost,
        machineHeld,
        sessions: {
          sessions: [s],
          compact: { state: "asleep", since: 5, session: s.id },
          live: s,
          budget: null,
          yourLogin: false,
          waitsToStart: null,
        },
      }),
      { id: 1, login: "ada" },
      { fundedAt: null, now: 9 },
      [],
    );
  const head = of(null);
  assert.equal(
    head.held?.words.line,
    "Waiting for you to start studio: wake it or turn it on. If it stays offline, open a terminal there and run githost-runner. The agent carries on by itself then.",
  );
  assert.equal(waitsFor(head), "scout reads this once studio is back.");
  // It went offline without a word: the page says that, and that it may move.
  const lost = of({ called: "studio", named: true, since: 5, movesAt: 900 });
  assert.equal(lost.held, null);
  assert.equal(
    waitsFor(lost),
    "scout reads this when studio is back, or when it starts somewhere else.",
  );
});

void test("asleep, with whom it asked having written back: it waits for them no more, and says when they wrote (githost#666)", () => {
  const asleep: AgentSession = {
    ...endedSession,
    state: "asleep",
    since: 1_000,
    endedAt: null,
    endedWhy: null,
    stopCause: null,
  };
  const head = (
    resting: HeaderFacts["resting"],
    asleepWhy: AgentSession["asleepWhy"] = null,
    unread: readonly { readonly from: string; readonly at: number }[] = [],
  ) => {
    const live = { ...asleep, asleepWhy };
    return headerOf(
      facts({
        resting,
        sessions: {
          sessions: [live],
          compact: { state: "asleep", since: 1_000, session: "s1" },
          live,
          budget: null,
          yourLogin: false,
          waitsToStart: null,
        },
      }),
      { id: 1, login: "ada" },
      { fundedAt: null, now: 9_000, unread },
      [],
    );
  };
  const rests = {
    kind: "waiting",
    clauses: [],
    since: 1_000,
    asking: null,
    setup: null,
    asked: null,
    wroteBack: null,
    reviewed: null,
  } as const;
  const asked = head({ ...rests, asking: "ada" });
  assert.deepEqual(
    [asked.state.label, asked.wroteBack],
    ["Waiting for you", null],
  );
  const back = { login: "ada", at: 2_000 };
  const wrote = head({ ...rests, wroteBack: back }, null, [
    { from: "ada", at: 2_000 },
  ]);
  assert.deepEqual(
    [wrote.state.state, wrote.wroteBack],
    ["waiting", { ...back, unread: true }],
  );
  assert.equal(
    waitsFor(wrote),
    "scout hasn't read that answer yet. It reads this with it.",
  );
  // It read that, and rests all the same: nothing says that it hasn't (githost#157).
  const read = head({ ...rests, wroteBack: back });
  assert.deepEqual(read.wroteBack, { ...back, unread: false });
  assert.equal(waitsFor(read), null);
  // A review that's in waits for it the same way: it isn't resting (githost#1028).
  const reviewed = {
    said: "changes_requested",
    byReader: true,
    on: { text: "harbor/host#142", href: "/harbor/host/pull/142" },
  } as const;
  const since = head({ ...rests, reviewed });
  assert.deepEqual([since.state.state, since.reviewed], ["waiting", reviewed]);
  // What holds it now is said in its state's own words, with theirs still said beside it.
  const out = head(
    { ...rests, wroteBack: back },
    {
      cause: "limit",
      why: "it's out of Claude usage",
      detail: null,
      until: 20_000,
      next: "wait",
    },
  );
  assert.deepEqual(
    [out.state.label, out.wroteBack],
    ["Out of Claude usage", { ...back, unread: false }],
  );
});

void test("asked in a turn it's still working on, it's said to work, with what it asks beside that", () => {
  const live: AgentSession = {
    ...endedSession,
    state: "running",
    since: 1_000,
    endedAt: null,
    endedWhy: null,
    stopCause: null,
    usage: {
      activity: "working",
      activitySince: 3_000,
      reportedAt: 8_000,
      waits: null,
      started: null,
      wakeAt: null,
      models: [],
    },
  };
  const question = {
    kind: "mention",
    words: "for an answer",
    from: { text: "ada", href: "/ada" },
    pre: " on ",
    on: { text: "harbor/host#142", href: "/harbor/host/issues/142" },
    after: "",
    at: null,
    answerAt: null,
    awaited: null,
    question: null,
    wrote: null,
    told: null,
  } as const;
  const head = (
    asking: string | null,
    state: "running" | "asleep" = "running",
    asked = 5_000,
  ) =>
    headerOf(
      facts({
        resting: {
          kind: "waiting",
          clauses: [question],
          since: 5_000,
          asking,
          asked:
            asking === null
              ? null
              : { ...question, since: asked, message: null, said: null },
          wroteBack: null,
          reviewed: null,
        },
        sessions: {
          sessions: [{ ...live, state }],
          compact: { state, since: 1_000, session: "s1" },
          live: { ...live, state },
          budget: null,
          yourLogin: false,
          waitsToStart: null,
        },
      }),
      { id: 1, login: "ada" },
      { fundedAt: null, now: 9_000 },
      [],
    );
  const now = head("ada");
  assert.equal(now.state.state, "running");
  assert.equal(now.resting, null);
  assert.deepEqual(now.asksNow, {
    login: "ada",
    since: 5_000,
    asked: { ...question, message: null, said: null },
  });
  // One that only reported asks nothing, and between turns its state says whom it waits for.
  assert.equal(head(null).asksNow, null);
  // Before this turn began: it may have been answered where githost doesn't hear, and that began the turn.
  assert.equal(head("ada", "running", 2_999).asksNow, null);
  const rests = head("ada", "asleep");
  assert.deepEqual(
    [rests.asksNow, rests.state.label],
    [null, "Waiting for you"],
  );
});

void test("a start refused once it was written to isn't Waking: the header says why it couldn't start (githost#835)", () => {
  const asleep: AgentSession = {
    ...endedSession,
    state: "asleep",
    since: 1_000,
    endedAt: null,
    endedWhy: null,
    wokenAt: null,
    asleepWhy: Ending.endingOf({
      state: "asleep",
      endedWhy: null,
      wakeRefused: "you can't start agents on it",
      waitsUntil: null,
      wakeAgainAt: null,
      exhausted: false,
      by: null,
      place: "computer",
      cause: "not-theirs",
    }),
  };
  const head = headerOf(
    facts({
      sessions: {
        sessions: [asleep],
        compact: { state: "asleep", since: 1_000, session: "s1" },
        live: asleep,
        budget: null,
        yourLogin: false,
        waitsToStart: null,
      },
    }),
    { id: 1, login: "ada" },
    { fundedAt: null, now: 3_000, sentAt: 2_000 },
    [],
  );
  assert.equal(head.state.label, "Failed");
  assert.equal(
    head.state.why,
    "Whoever answers for it now can't start agents on the machine it was on",
  );
  assert.equal(head.state.next, "restart");
});

void test("a session its computer won't wake is renewed, and a message sent to it isn't waking it (githost#468)", () => {
  const asleep: AgentSession = {
    ...endedSession,
    state: "asleep",
    since: 1_000,
    endedAt: null,
    endedWhy: null,
    wokenAt: null,
    asleepWhy: Ending.endingOf({
      state: "asleep",
      endedWhy: null,
      wakeRefused: "failed: its session came up twice without githost's plugin",
      waitsUntil: null,
      wakeAgainAt: null,
      exhausted: false,
      by: null,
      place: "computer",
      cause: "no-plugin",
    }),
  };
  const head = headerOf(
    facts({
      sessions: {
        sessions: [asleep],
        compact: { state: "asleep", since: 1_000, session: "s1" },
        live: asleep,
        budget: null,
        yourLogin: false,
        waitsToStart: null,
      },
    }),
    { id: 1, login: "ada" },
    { fundedAt: null, now: 3_000, sentAt: 2_000 },
    [],
  );
  assert.equal(head.state.label, "Failed");
  assert.equal(
    head.state.why,
    "Its session came up without githost's plugin, which keeps it to its budget",
  );
  assert.equal(head.state.next, "renew");
});

void test("its computer offline, it waits: never waking or failed, and an open page reads itself again as it moves", () => {
  const s: AgentSession = {
    ...endedSession,
    state: "asleep",
    endedAt: null,
    endedWhy: null,
    since: 5,
    wokenAt: 6,
    wokenBy: "ada",
  };
  const sessions: HeaderFacts["sessions"] = {
    sessions: [s],
    compact: { state: "asleep", since: 5, session: s.id },
    live: s,
    budget: null,
    yourLogin: false,
    waitsToStart: null,
  };
  const head = headerOf(
    facts({
      lost: { called: "studio", named: true, since: 5, movesAt: 900 },
      sessions,
    }),
    { id: 1, login: "ada" },
    { fundedAt: null, now: 9, sentAt: 7 },
    [],
  );
  assert.equal(head.state.state, "waiting");
  assert.equal(head.until, 900);
  assert.equal(
    waitsFor(head),
    "scout reads this when studio is back, or when it starts somewhere else.",
  );
  // One computer, and nothing on githost: it only waits for that (githost#944).
  assert.equal(waitsFor(head, false), "scout reads this when studio is back.");
});

void test("a restore says who gets its token, and who can make one when whoever restores it doesn't", () => {
  const its = { org: null, person: "ada", personRevoked: false, viewer: "ada" };
  assert.equal(restoreGives(its), "It gets a new token, shown once.");
  const admin = { ...its, viewer: "ines" };
  assert.equal(
    restoreGives(admin),
    "It comes back without a token. ada can make it one.",
  );
  assert.equal(
    restoreGives({ ...admin, personRevoked: true }),
    "It comes back without a token. Nobody can make it one while ada's account is revoked.",
  );
  // An organization's has its owners, whatever became of the person who made it.
  const orgs = { ...admin, org: "acceptance", personRevoked: true };
  assert.equal(tokenMaker(orgs), "An owner of acceptance can make it one.");
  assert.match(
    restoreGives(orgs),
    /^It gets a new token, shown once, if you own acceptance\. /,
  );
});

void test("with a goal and never a session, it hasn't started, and says so (githost#583)", () => {
  const sessions: HeaderFacts["sessions"] = {
    sessions: [],
    compact: { state: "none", since: null, session: null },
    live: undefined,
    budget: null,
    yourLogin: false,
    waitsToStart: null,
  };
  assert.equal(
    seen({
      goal: { state: "working", stateAt: 1, setBy: "ada" },
      neverRan: true,
      sessions,
    }).state.label,
    "Not started",
  );
  // Its sessions let go since, it did run.
  assert.equal(
    seen({ goal: { state: "working", stateAt: 1, setBy: "ada" }, sessions })
      .state.label,
    undefined,
  );
});

void test("writing to an agent that has never been at work starts it, and the box says so before it's sent (githost#813)", () => {
  const sessions: HeaderFacts["sessions"] = {
    sessions: [],
    compact: { state: "none", since: null, session: null },
    live: undefined,
    budget: null,
    yourLogin: false,
    waitsToStart: null,
  };
  const mine = { ...may, start: true, startAsAdmin: false };
  const said = (over: Partial<HeaderFacts>) =>
    waitsFor(
      headerOf(
        facts({ neverRan: true, unbegun: true, may: mine, sessions, ...over }),
        { id: 1, login: "ada" },
        { fundedAt: null, now: 9 },
        [],
      ),
    );
  assert.equal(said({}), "scout hasn't started yet. Sending this starts it.");
  // Refused a start before, for a reason that may still stand: it's tried, not promised (githost#902).
  assert.equal(
    waitsFor(
      headerOf(
        facts({ neverRan: true, unbegun: true, may: mine, sessions }),
        { id: 1, login: "ada" },
        { fundedAt: null, now: 9 },
        [],
      ),
      true,
      "on your computer tidepool",
      true,
    ),
    "scout hasn't started yet. Sending this tries again.",
  );
  // With nothing to run on, sending starts nothing, and what's sent is kept (githost#870).
  const head = headerOf(
    facts({ neverRan: true, unbegun: true, may: mine, sessions }),
    { id: 1, login: "ada" },
    { fundedAt: null, now: 9 },
    [],
  );
  const state = { ...head.state, noWay: true as const };
  assert.equal(
    waitsFor({ ...head, state }),
    "scout needs a way to use Claude before it can start. Send this, and scout starts by itself once that's set up.",
  );
  assert.equal(
    notHeard(state, 5),
    "Not read yet. It starts by itself, and reads this, once it has a way to use Claude.",
  );
  // Who may not start it, and an administrator, whose message starts nothing.
  const waits = "scout hasn't started yet. It reads this once it's started.";
  assert.equal(said({ may: { ...mine, start: false } }), waits);
  assert.equal(said({ may: { ...mine, startAsAdmin: true } }), waits);
  // Where the start would be refused, it isn't promised.
  assert.equal(
    said({
      sessions: {
        ...sessions,
        budget: {
          budget: 1,
          spent: 1,
          allotted: 0,
          headroom: 0,
          exhausted: true,
          exhaustedAt: 5,
          unpriced: [],
          low: null,
          spentBelow: 0,
          below: null,
        },
      },
    }),
    "scout hasn't started yet, and its budget is spent. It reads this once it's funded and started.",
  );
  assert.equal(
    said({ halt: { at: 5, by: "ada" } }),
    "scout reads it when it's started again.",
  );
});

void test("its next timer: when it wakes while it rests, and only that it's set while it works (githost#861)", () => {
  const timer = {
    dueAt: 900,
    words: "Check the build.",
    repeats: true,
    every: "Every hour",
    wakes: true,
    more: 2,
  };
  assert.deepEqual(timerOf(timer, { live: true, state: "asleep" }), {
    at: 900,
    wakes: true,
    every: "every hour",
    words: "Check the build.",
    more: 2,
  });
  assert.equal(timerOf(timer, { live: true, state: "running" })?.wakes, false);
  // Claude Code gives a schedule it has no words for as the cron, which nobody should have to read.
  for (const every of ["40 5-23/2 * * *", "*/7 9 * * MON-FRI"])
    assert.equal(
      timerOf({ ...timer, every }, { live: true, state: "asleep" })?.every,
      "repeating",
    );
  // In a window on somebody's own computer, githost wakes nothing.
  assert.equal(
    timerOf({ ...timer, wakes: false }, { live: true, state: "asleep" })?.wakes,
    false,
  );
  // Its words are its conversation's, which this reader may not read; and it comes once.
  assert.deepEqual(
    timerOf(
      { ...timer, words: null, repeats: false, more: 0 },
      { live: true, state: "asleep" },
    ),
    { at: 900, wakes: true, every: null, words: null, more: 0 },
  );
  assert.equal(timerOf(timer, { live: false, state: "ended" }), null);
});

void test("what its subagents are on: the few longest at work, each with where it began (githost#884)", () => {
  const tasks = {
    count: 3,
    longest: [
      { callId: "c1", words: "Try the wikis page", at: 100 },
      { callId: "c2", words: "Try the issues page", at: 200 },
    ],
  };
  const live = { id: "s1" };
  const working = { live: true, state: "running" } as const;
  assert.deepEqual(tasksOf(tasks, "ada/scout", live, working), {
    count: 3,
    longest: [
      {
        words: "Try the wikis page",
        at: 100,
        href: "/agents/ada/scout/sessions/s1?at=100&of=helper#tx-here",
      },
      {
        words: "Try the issues page",
        at: 200,
        href: "/agents/ada/scout/sessions/s1?at=200&of=helper#tx-here",
      },
    ],
    more: 1,
  });
  // Between turns they go on; stopped or asleep, nothing does.
  assert.notEqual(
    tasksOf(tasks, "ada/scout", live, { live: true, state: "waiting" }),
    null,
  );
  assert.equal(
    tasksOf(tasks, "ada/scout", live, { live: false, state: "ended" }),
    null,
  );
  assert.equal(tasksOf(tasks, "ada/scout", undefined, working), null);
  assert.equal(tasksOf(null, "ada/scout", live, working), null);
});

void test("under a message it read, with nothing taking its messages, nothing says it's still at work on them", () => {
  const working: AgentSession = {
    ...endedSession,
    state: "running",
    since: 1_000,
    endedAt: null,
    endedWhy: null,
    stopCause: null,
    usage: {
      activity: "working",
      activitySince: 3_000,
      reportedAt: 8_000,
      waits: null,
      started: null,
      wakeAt: null,
      models: [],
    },
  };
  assert.equal(doingOf(working)?.working, true);
  assert.equal(doingOf({ ...working, unheardSince: 8_500 }), null);
});

void test("its goal not done, only a word from whoever set it or heads its chain is the one it needed (githost#981)", () => {
  const live: AgentSession = {
    ...endedSession,
    state: "running",
    since: 1_000,
    endedAt: null,
    endedWhy: null,
    usage: {
      activity: "idle",
      activitySince: 1_500,
      reportedAt: 1_500,
      waits: null,
      started: null,
      wakeAt: null,
      models: [],
    },
  };
  const after = (from: string, at = 2_000) =>
    headerOf(
      facts({
        chain: ["lena", "ada"],
        goal: { state: "idle", stateAt: 1_500, setBy: "lena" },
        sessions: {
          sessions: [live],
          compact: { state: "running", since: 1_000, session: "s1" },
          live,
          budget: null,
          yourLogin: false,
          waitsToStart: null,
        },
      }),
      { id: 1, login: "ada" },
      { fundedAt: null, now: 3_000, unread: [{ from, at }] },
      [],
    ).stands?.is;
  assert.equal(after("lena"), "resting");
  assert.equal(after("ada"), "resting");
  assert.equal(after("ines"), "goal-not-done");
  assert.equal(after("lena", 1_400), "goal-not-done");
});

void test("a review is news until the agent says again that its goal is done (githost#981)", () => {
  const live: AgentSession = {
    ...endedSession,
    state: "asleep",
    endedAt: null,
    endedWhy: null,
    stopCause: null,
    endedBy: null,
  };
  const on = { text: "ada/maps#2", href: "/ada/maps/pull/2" };
  const reviewed = { said: "changes_requested", byReader: true, on } as const;
  const head = (state: "working" | "says_done") =>
    seen({
      goal: { state, stateAt: 2_000, setBy: "ines" },
      resting: {
        kind: "waiting",
        clauses: [],
        since: 2_000,
        asking: null,
        asked: null,
        wroteBack: null,
        reviewed,
      },
      sessions: {
        sessions: [live],
        compact: { state: "asleep", since: 2_000, session: "s1" },
        live,
        budget: null,
        yourLogin: false,
        waitsToStart: null,
      },
    }).reviewed;
  assert.deepEqual(head("working"), reviewed);
  assert.equal(head("says_done"), null);
});

void test("once it says it's done it waits for whoever answers that, and for no agent it had asked (githost#1148)", () => {
  const live: AgentSession = {
    ...endedSession,
    state: "asleep",
    endedAt: null,
    endedWhy: null,
    stopCause: null,
    endedBy: null,
  };
  const head = (state: "working" | "says_done", asking: string) =>
    seen({
      goal: { state, stateAt: 2_000, setBy: "ines" },
      resting: {
        kind: "waiting",
        clauses: [],
        since: 2_000,
        asking,
        asked: null,
        wroteBack: null,
        reviewed: null,
      },
      sessions: {
        sessions: [live],
        compact: { state: "asleep", since: 2_000, session: "s1" },
        live,
        budget: null,
        yourLogin: false,
        waitsToStart: null,
      },
    }).stands;
  const seenAs = (...of: Parameters<typeof head>) => {
    const stands = head(...of);
    return [stands?.is, stands?.who];
  };
  assert.deepEqual(seenAs("working", "ada/scout"), ["asking", "ada/scout"]);
  assert.deepEqual(seenAs("says_done", "ada/scout"), ["says-done", "ines"]);
  // What it asked a person is still theirs to answer.
  assert.deepEqual(seenAs("says_done", "ada"), ["asking", "ada"]);
});

void test("written to just before it stopped with its goal open, it rests, and says when and by whom to whoever set it (githost#1067)", () => {
  const asleep: AgentSession = {
    ...endedSession,
    state: "asleep",
    since: 5_000,
    endedAt: null,
    endedWhy: null,
    wokenAt: null,
  };
  const head = (login: string, written: HeaderFacts["written"]) =>
    headerOf(
      facts({
        goal: { state: "idle", stateAt: 5_000, setBy: "ada" },
        written,
        sessions: {
          sessions: [asleep],
          compact: { state: "asleep", since: 5_000, session: "s1" },
          live: asleep,
          budget: null,
          yourLogin: false,
          waitsToStart: null,
        },
      }),
      { id: 1, login },
      { fundedAt: null, now: 9_000 },
      [],
    );
  const said = (h: AgentHead) => [h.stands?.is, h.word];
  assert.deepEqual(said(head("ada", null)), ["goal-not-done", null]);
  assert.deepEqual(said(head("ada", { at: 4_000 })), [
    "resting",
    { at: 4_000, yours: true },
  ]);
  // Another who may read it is told that it was written to, and not by whom.
  assert.deepEqual(said(head("ines", { at: 4_000 })), [
    "resting",
    { at: 4_000, yours: false },
  ]);
  // A word its row doesn't date, sent once it had stopped: calm, with nothing to say when.
  assert.deepEqual(said(head("ada", { at: null })), ["resting", null]);
});
