// An agent's state as its page says it (lib/account/agent-state.ts): working, and whether it gets its
// messages; resting between turns, and why it stopped, with the one next act, where something is
// against it.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agentState,
  offOf,
  offWords,
  restingSince,
  beganFresh,
  notHeard,
  restartWords,
  soonBackWords,
  TRYING_READS,
  questionWords,
} from "../src/lib/account/agent-state.ts";
import type { AgentSession, AsleepWhy, Usage } from "../src/lib/sessions.ts";

const RESET = Date.UTC(2026, 11, 18, 12);

// Only what agentState reads of a live session: its id and what's against it.
const session = (asleepWhy: AsleepWhy | null, runner = "r1") =>
  ({
    id: "s1",
    runner,
    asleepWhy,
    wokeUnread: null,
    restartFailed: null,
    asking: null,
    refused: null,
  }) as AgentSession;

const asleep = (why: AsleepWhy | null) =>
  agentState({
    compact: { state: "asleep", since: 5, session: "s1" },
    newest: session(why),
    budget: null,
    gone: null,
  });

void test("waiting for a place among its owner's agents, it says so, and that it starts by itself", () => {
  const waiting = Object.assign(session(null), { queued: true });
  for (const state of ["starting", "asleep"] as const) {
    const s = agentState({
      compact: { state, since: 5, session: "s1" },
      newest: waiting,
      budget: null,
      gone: null,
    });
    assert.equal(s.state, "starting");
    assert.equal(s.label, "Waiting");
    assert.equal(s.at, 5);
    assert.match(
      s.why ?? "",
      /running as may at once.*starts by itself when one finishes or is stopped/,
    );
    assert.equal(s.waiting, true);
    assert.equal(s.next, "none");
  }
  // Out of budget is what's said first: funding is the one thing that starts it.
  const out = agentState({
    compact: { state: "starting", since: 5, session: "s1" },
    newest: waiting,
    budget: {
      budget: 1,
      spent: 1,
      allotted: 0,
      headroom: 0,
      exhausted: true,
      exhaustedAt: 4,
      unpriced: [],
      low: null,
      spentBelow: 0,
      below: null,
    },
    gone: null,
  });
  assert.equal(out.state, "exhausted");
});

void test("past its account's limit for the month it waits, and nothing says it broke (githost#739)", () => {
  const until = 1_800_000_000_000;
  for (const cause of ["machine-minutes", "machine-limit"] as const) {
    const s = asleep({
      cause,
      why: "its account's cloud machines reached their limit for the month",
      until,
      next: "wait",
      detail: null,
    });
    assert.deepEqual(
      [s.state, s.label, s.limited, s.until],
      ["asleep", "Waiting", true, until],
    );
    assert.match(notHeard(s, 2), /when it carries on/);
  }
});

void test("asleep with nothing against it is resting", () => {
  const s = asleep(null);
  assert.equal(s.state, "done");
  assert.equal(s.why, null);
  assert.equal(s.next, "none");
});

void test("woken, its session running while the listing still says asleep, it's working, not resting", () => {
  const woken = Object.assign(session(null), {
    state: "running" as const,
    since: 9,
    usage: { activity: "idle", activitySince: 3 },
  });
  const s = agentState({
    compact: { state: "asleep", since: 5, session: "s1" },
    newest: woken,
    budget: null,
    gone: null,
  });
  assert.deepEqual([s.state, s.label], ["running", "Working"]);
  // A session older than the listing's word is the listing's to say.
  const stale = agentState({
    compact: { state: "asleep", since: 10, session: "s1" },
    newest: woken,
    budget: null,
    gone: null,
  });
  assert.equal(stale.state, "done");
});

void test("asleep on a computer that's off, it says so and what starts it again, never resting", () => {
  const on = (why: AsleepWhy | null, online: boolean) =>
    agentState({
      compact: { state: "asleep", since: 5, session: "s1" },
      newest: Object.assign(session(why), { state: "asleep" as const }),
      budget: null,
      gone: null,
      off: offOf(session(why), [{ id: "r1", name: "laptop", online }]),
    });
  const off = on(null, false);
  assert.equal(off.state, "asleep");
  assert.equal(off.label, "Asleep: laptop is off");
  assert.equal(
    off.why,
    "It reads what's sent to it once githost-runner runs on laptop again",
  );
  assert.equal(off.next, "none");
  // Stopped by its person while it worked: the same, not a failure.
  const stopped: AsleepWhy = {
    cause: "wake-refused",
    why: "its computer wouldn't wake it",
    until: null,
    next: "restart",
    detail: "laptop was stopped by its person",
  };
  assert.equal(on(stopped, false).label, "Asleep: laptop is off");
  // It had work to go on with, which one at rest hasn't.
  assert.equal(
    on(stopped, false).why,
    "It goes on once githost-runner runs on laptop again",
  );
  // The same to a reader auth doesn't name the computer to (githost#994).
  assert.equal(
    on({ ...stopped, detail: "its computer was stopped by its person" }, false)
      .label,
    "Asleep: laptop is off",
  );
  // The press beside it starts it elsewhere; there's nothing to move where nothing was under way.
  assert.equal(on(stopped, false).stoppedOn, "laptop");
  assert.equal(off.stoppedOn, undefined);
  // On, it's resting; gone without a word is its own case (githost#237).
  assert.equal(on(null, true).state, "done");
  assert.equal(
    on({ ...stopped, detail: "machine-lost: laptop went offline" }, false)
      .label,
    "Failed",
  );
});

void test("refused a wake githost tries again by itself, it waits, with nothing to press; given up on, it's stopped (githost#815)", () => {
  const refused = {
    cause: "secrets-unread",
    why: "waiting for its secrets, which githost couldn't read",
    detail: null,
  } as const;
  const trying = asleep({ ...refused, until: RESET, next: "wait" });
  assert.equal(trying.label, "Waiting");
  assert.equal(trying.trying, true);
  assert.equal(trying.until, RESET);
  assert.equal(
    trying.why,
    "Waiting for its secrets, which githost couldn't read",
  );
  assert.equal(notHeard(trying, 2), TRYING_READS);
  const over = asleep({ ...refused, until: null, next: "restart" });
  assert.equal(over.trying, undefined);
  assert.equal(over.label, "Failed");
  // What's sent then doesn't start it, so it isn't said to be on its way (githost#1009).
  assert.equal(
    notHeard(over, 2),
    "Not read yet. It reads this when it's started again.",
  );
  // One that couldn't sign in there tries once more for a message: its machine may only have been slow.
  const barred = asleep({
    cause: "no-githost",
    why: "couldn't sign in to githost on its computer",
    detail: null,
    until: null,
    next: "restart",
  });
  assert.equal(barred.sendWaits, undefined);
  // Its provider was away: a message has it try again.
  assert.equal(
    asleep({
      cause: "provider-away",
      why: "its model provider wasn't answering",
      detail: null,
      until: null,
      next: "restart",
    }).sendWaits,
    undefined,
  );
  // Its owner's usage limit is a wait too, and not a try githost makes.
  assert.equal(
    asleep({
      cause: "limit",
      why: "out of Claude usage",
      until: RESET,
      next: "wait",
      detail: null,
    }).trying,
    undefined,
  );
});

void test("woken, and asleep again before it read what waits, it isn't resting: it says so, and when githost tries next", () => {
  const s = agentState({
    compact: { state: "asleep", since: 5, session: "s1" },
    newest: Object.assign(session(null), { wokeUnread: RESET }),
    budget: null,
    gone: null,
  });
  assert.equal(s.state, "asleep");
  assert.equal(s.label, "Waiting");
  assert.equal(s.trying, true);
  assert.equal(s.until, RESET);
  assert.match(s.why ?? "", /went back to sleep before it read/);
  assert.equal(notHeard(s, 2), TRYING_READS);
  assert.equal(asleep(null).state, "done");
});

void test("asleep since its computer went offline, it waits, and says for which: it hasn't failed (githost#470)", () => {
  const why: AsleepWhy = {
    cause: "machine-lost",
    why: "lost contact with its computer",
    until: null,
    next: "restart",
    detail: "machine-lost: studio went offline",
  };
  const lost = { called: "studio", named: true, since: 5, movesAt: 900 };
  const s = agentState({
    compact: { state: "asleep", since: 5, session: "s1" },
    newest: Object.assign(session(why), { state: "asleep" as const }),
    budget: null,
    gone: null,
    lost,
  });
  assert.equal(s.state, "waiting");
  assert.equal(s.next, "none");
  assert.deepEqual(s.lost, lost);
  assert.equal(s.why, "Its computer, studio, is offline");
});

void test("asleep on a computer the viewer stopped, it says they did, and what carries it on", () => {
  assert.equal(
    offWords("studio", "workingByYou").goesOn,
    "You stopped githost-runner on studio. It carries on when you run it again",
  );
});

void test("asleep on a person's own machine, it says githost can't start it there", () => {
  const s = agentState({
    compact: { state: "asleep", since: 5, session: "s1" },
    newest: session(null, "machine:0b5e2a4c"),
    budget: null,
    gone: null,
  });
  assert.equal(s.state, "done");
  assert.match(
    s.why ?? "",
    /^githost can't hear from Claude Code on its machine/,
  );
  assert.equal(s.next, "none");
  // By its computer's name to whoever that is, as the lists say it (githost#981).
  const on = (computer: string | null) =>
    agentState({
      compact: { state: "asleep", since: 5, session: "s1" },
      newest: session(null, "machine:0b5e2a4c"),
      budget: null,
      gone: null,
      window: { who: "scout", computer, owner: "mona" },
    }).why;
  assert.equal(
    on("reef-laptop"),
    "githost can't hear from Claude Code on reef-laptop. Open it there: what you write to scout waits until then",
  );
  assert.equal(
    on(null),
    "githost can't hear from Claude Code on mona's computer. What you write to scout waits until it's open there",
  );
});

void test("asleep after a refused turn has failed, says why, and can be started again", () => {
  const s = asleep({
    cause: "turn-refused",
    why: "Claude refused its last turn",
    until: null,
    next: "restart",
    detail: null,
  });
  assert.equal(s.state, "failed");
  assert.equal(s.label, "Failed");
  assert.equal(s.why, "Claude refused its last turn");
  assert.equal(s.next, "restart");
  assert.equal(s.live, true);
});

void test("Claude Code that kept crashing has failed, says so, and is started by a press, not by a look", () => {
  const s = asleep({
    cause: "harness-failed",
    why: "Claude Code kept crashing in the middle of its turn",
    until: null,
    next: "restart",
    detail: null,
  });
  assert.equal(s.state, "failed");
  assert.equal(s.label, "Failed");
  assert.equal(s.why, "Claude Code kept crashing in the middle of its turn");
  assert.equal(s.next, "restart");
  assert.equal(s.keptFailing, true);
  // A refused turn isn't one that kept failing: Wake starts it.
  assert.equal(
    asleep({
      cause: "turn-refused",
      why: "Claude refused its last turn",
      until: null,
      next: "restart",
      detail: null,
    }).keptFailing,
    undefined,
  );
});

void test("asleep on its owner's Claude limit says so, and when it starts again by itself", () => {
  const s = asleep({
    cause: "limit",
    why: "out of Claude usage",
    until: RESET,
    next: "wait",
    detail: null,
  });
  assert.equal(s.label, "Out of Claude usage");
  assert.equal(s.until, RESET);
  assert.equal(s.next, "wait");
});

void test("asleep for want of funds, it's out of budget", () => {
  const s = asleep({
    cause: "budget",
    why: "ran out of budget",
    until: null,
    next: "fund",
    detail: null,
  });
  assert.equal(s.state, "exhausted");
  assert.equal(s.label, undefined);
  assert.equal(s.next, "fund");
});

void test("what's against another session of its isn't said of this one", () => {
  const s = agentState({
    compact: { state: "asleep", since: 5, session: "s2" },
    newest: session({
      cause: "turn-refused",
      why: "Claude refused its last turn",
      until: null,
      next: "restart",
      detail: null,
    }),
    budget: null,
    gone: null,
  });
  assert.equal(s.state, "done");
});

void test("nothing taking its messages is said beside Working, not instead of it", () => {
  const s = agentState({
    compact: { state: "unheard", since: 5, session: "s1" },
    newest: undefined,
    budget: null,
    gone: null,
  });
  assert.equal(s.state, "running");
  assert.equal(s.label, "Working");
  assert.equal(s.unheard, 5);
});

void test("a working agent that gets its messages says only that", () => {
  const s = agentState({
    compact: { state: "running", since: 5, session: "s1" },
    newest: undefined,
    budget: null,
    gone: null,
  });
  assert.equal(s.label, "Working");
  assert.equal(s.unheard, undefined);
});

// A session that's up, with what its plugin last said of its turns.
const up = (
  activity: "working" | "idle" | null,
  activitySince: number,
  state: AgentSession["state"] = "running",
  waits: Partial<Pick<Usage, "waits" | "started" | "wakeAt">> = {},
): AgentSession =>
  Object.assign(session(null), {
    state,
    since: 100,
    usage: {
      activity,
      activitySince,
      reportedAt: activitySince,
      waits: null,
      started: null,
      wakeAt: null,
      ...waits,
      models: [],
    },
  });

const stateOf = (newest: AgentSession, state: "running" | "unheard") =>
  agentState({
    compact: { state, since: 100, session: "s1" },
    newest,
    budget: null,
    gone: null,
  });

void test("its turn over and its session still up, it's resting, since the turn ended", () => {
  const s = stateOf(up("idle", 160), "running");
  assert.equal(s.state, "done");
  assert.equal(s.label, undefined);
  assert.equal(s.at, 160);
  assert.equal(s.live, true);
});

void test("its turn over with something it started still going, it's waiting, not resting (githost#470)", () => {
  const s = stateOf(
    up("idle", 160, "running", { waits: "started", wakeAt: null }),
    "running",
  );
  assert.equal(s.state, "waiting");
  assert.equal(s.why, "It's waiting for something it started");
  assert.equal(s.at, 160);
  assert.equal(s.until, undefined);
  const woken = stateOf(
    up("idle", 160, "running", {
      waits: "started",
      started: { count: 1 },
      wakeAt: 900,
    }),
    "running",
  );
  assert.equal(woken.until, 900);
  // An ended session reads ended, never waiting: auth clears it, and an ended one isn't resting.
  assert.equal(
    stateOf(
      up("idle", 160, "ended", { waits: "started", wakeAt: null }),
      "running",
    ).label,
    "Working",
  );
});

void test("what it waits for is said by kind and count, and never that a command will end (githost#470)", () => {
  const said = (started: Usage["started"], wakeAt: number | null = null) => {
    const s = stateOf(
      up("idle", 160, "running", { waits: "started", started, wakeAt }),
      "running",
    );
    return [s.why, s.whyAt];
  };
  assert.deepEqual(said({ count: 1, kind: "command", since: 120 }), [
    "Its turn is over. A command it started is still running",
    undefined,
  ]);
  assert.deepEqual(said({ count: 1, kind: "helper" }), [
    "It's waiting for a helper it started",
    undefined,
  ]);
  assert.deepEqual(said({ count: 2, kind: "helper" }), [
    "It's waiting for 2 helpers it started",
    undefined,
  ]);
  assert.deepEqual(said({ count: 1, kind: "watch" }), [
    "It's watching for something to change",
    undefined,
  ]);
  assert.deepEqual(said({ count: 2, kind: "command" }), [
    "Its turn is over. 2 commands it started are still running",
    undefined,
  ]);
  assert.deepEqual(said({ count: 3 }), [
    "It's waiting for 3 things it started",
    undefined,
  ]);
  // Nothing running, only a time it set.
  assert.deepEqual(said(null, 900), ["It looks again by itself", 900]);
});

void test("in a turn, or with nothing said of one, it's working", () => {
  assert.equal(stateOf(up("working", 160), "running").label, "Working");
  // For as long as this turn has gone on, not since its session came up; where nothing says, since then.
  assert.equal(stateOf(up("working", 160), "running").at, 160);
  assert.equal(stateOf(up("working", 60), "running").at, 100);
  assert.equal(stateOf(up(null, 160), "running").label, "Working");
});

void test("brought back up, the turn it ended before that doesn't make it done", () => {
  assert.equal(stateOf(up("idle", 60), "running").label, "Working");
});

void test("only a session that's up is said to rest by its turn", () => {
  assert.equal(restingSince(up("idle", 160)), 160);
  assert.equal(restingSince(up("idle", 160, "asleep")), null);
  assert.equal(restingSince(up("idle", 160, "starting")), null);
  assert.equal(restingSince(undefined), null);
});

void test("between turns and not getting messages, it says both", () => {
  const s = stateOf(up("idle", 160), "unheard");
  assert.equal(s.state, "done");
  assert.equal(s.unheard, 100);
});

void test("another session's turn says nothing of this one", () => {
  const s = agentState({
    compact: { state: "running", since: 100, session: "s2" },
    newest: up("idle", 160),
    budget: null,
    gone: null,
  });
  assert.equal(s.label, "Working");
});

void test("a message it hasn't heard says it's on its way while it wakes", () => {
  const st = {
    state: "starting",
    label: "Waking",
    at: 1,
    live: true,
    by: null,
    why: null,
    session: null,
    next: "none",
  } as const;
  assert.equal(
    notHeard(st, 2),
    "Not read yet. It's waking, and reads this as it starts.",
  );
  // Revoked or retired, nothing starts it by itself.
  assert.equal(
    notHeard({ ...st, state: "none", label: "Revoked" }, 2),
    "Not read. It's revoked, so it reads this only if it's restored and started.",
  );
  assert.equal(
    notHeard({ ...st, state: "none", label: "Retired" }, 2),
    "Not read before it retired",
  );
  // Held for its computer or codespace, nothing is waking: the header says what it waits for (githost#200).
  assert.equal(
    notHeard({ ...st, held: { didnt: false } }, 2),
    "Not read yet. It reads this once it starts.",
  );
  assert.equal(
    notHeard({ ...st, held: { didnt: true } }, 2),
    "Not read yet. It reads this when it's started again.",
  );
  // Its session is the live one meanwhile, and it's on no step (githost#163).
  assert.equal(
    notHeard({ ...st, state: "running", held: { didnt: false } }, 2),
    "Not read yet. It reads this once it starts.",
  );
  // Waiting for a place says why beside it, so the line doesn't promise a start.
  assert.equal(
    notHeard({ ...st, why: "As many are running as may" }, 2),
    "Not read yet",
  );
  // At rest, a goal or a Not yet brings it back, and somebody else's comment may not (githost#1114).
  const rests = { ...st, state: "done", label: "Resting" } as const;
  assert.equal(
    notHeard(rests, 2, true, 3),
    "Not read yet. This brings it back, and it reads this first.",
  );
  assert.equal(notHeard(rests, 2, true, 2 + 3 * 60_000), "Not read yet");
  assert.equal(notHeard(rests, 2), "Not read yet");
  assert.equal(
    notHeard({ ...rests, state: "none", live: false }, 2, true),
    "Not read yet. It reads this once it's started again.",
  );
  assert.equal(
    notHeard({ ...rests, state: "exhausted", next: "fund" }, 2),
    "Not read yet. It reads this once it's funded.",
  );
  assert.equal(
    notHeard({ ...rests, sendWaits: true }, 2, true),
    "Not read yet. It reads this when it's started again.",
  );
});

void test("started again and not up yet, it's on no step that a message would wait behind (githost#1148)", () => {
  const at = (state: "starting" | "running") =>
    agentState({
      compact: { state, since: 5, session: "s1" },
      newest: undefined,
      budget: null,
      gone: null,
    });
  assert.equal(at("starting").begins, true);
  assert.equal(at("running").begins, undefined);
});

void test("a message that woke it waits behind no step; one sent as it works does (githost#200)", () => {
  const st = {
    state: "running",
    label: "Working",
    at: 5,
    live: true,
    by: null,
    why: null,
    session: "s1",
    next: "none",
  } as const;
  assert.equal(
    notHeard(st, 4),
    "Not read yet. It has started, and reads this next.",
  );
  assert.equal(
    notHeard(st, 6),
    "Not read yet. It reads this after the step it's on.",
  );
  assert.equal(
    notHeard({ ...st, begins: true }, 6),
    "Not read yet. It's starting, and reads this once it has.",
  );
});

void test("a message to an agent whose computer is offline says what it waits for", () => {
  const st = {
    state: "waiting",
    label: undefined,
    at: 1,
    live: true,
    by: null,
    why: "Its computer, studio, is offline",
    session: null,
    next: "none",
  } as const;
  assert.equal(
    notHeard(
      { ...st, lost: { called: "studio", named: true, since: 1, movesAt: 2 } },
      2,
    ),
    "Not read yet. It reads this once studio is back, or when it starts somewhere else.",
  );
  assert.equal(
    notHeard(
      {
        ...st,
        lost: { called: "studio", named: true, since: 1, movesAt: null },
      },
      2,
    ),
    "Not read yet. It reads this once studio is back.",
  );
  // To a reader who isn't told its name (githost#994).
  assert.equal(
    notHeard(
      {
        ...st,
        lost: {
          called: "mona's computer",
          named: false,
          since: 1,
          movesAt: null,
        },
      },
      2,
    ),
    "Not read yet. It reads this once mona's computer is back.",
  );
});

void test("a question open in its session is waited on, never work (githost#760)", () => {
  const on = (state: "running" | "asleep", kind: string | null) =>
    agentState({
      compact: { state, since: 5, session: "s1" },
      newest: Object.assign(session(null), {
        state,
        asking: { for: kind, since: 7 },
      }),
      budget: null,
      gone: null,
    });
  const mine = on("running", "permission prompt");
  assert.deepEqual(
    [mine.state, mine.label, mine.at],
    ["asking", "Waiting for you", 7],
  );
  assert.ok(mine.question !== undefined);
  assert.match(
    questionWords(mine.question, "ada", null),
    /asking for your permission/,
  );
  // Where to answer it, by the name its person gave that computer.
  assert.equal(
    questionWords(mine.question, "ada", "studio-mac"),
    "It's asking for your permission in its session on studio-mac, and waits until you answer there.",
  );
  assert.match(notHeard(mine, 2), /once you've answered its question/);
  // Nobody signed in to Claude on its computer: no question to answer, but it waits for its person all the same.
  const out = on("running", "sign-in");
  assert.equal(out.label, "Waiting for you");
  assert.ok(out.question !== undefined);
  assert.match(
    questionWords(out.question, "ada", null),
    /Sign in there, then write/,
  );
  assert.match(notHeard(out, 2), /until you sign in to Claude on its computer/);
  // Told no kind, the viewer isn't who may answer.
  const theirs = on("running", null);
  assert.equal(theirs.label, "Waiting for an answer");
  assert.ok(theirs.question !== undefined);
  assert.match(
    questionWords(theirs.question, "ada", "studio-mac"),
    /until ada answers/,
  );
  // Nobody answered in time: its person's message brings it back, and to anyone else it's resting.
  const slept = on("asleep", "input needed");
  assert.ok(slept.question !== undefined);
  assert.match(
    questionWords(slept.question, "ada", "studio-mac"),
    /Write to it and it goes on/,
  );
  assert.equal(on("asleep", null).state, "done");
});

void test("up with its last turn refused by Claude, it says so and why, never resting, working or deaf (githost#915)", () => {
  const why = {
    cause: "turn-refused",
    why: "Claude refused its last turn: too large",
    until: null,
    next: "restart",
    detail: "too large",
    at: 9,
  } as const;
  const on = (
    state: "running" | "unheard" | "asleep",
    over: Partial<AgentSession> = {},
  ) =>
    agentState({
      compact: { state, since: 5, session: "s1" },
      newest: Object.assign(session(null), {
        state: state === "asleep" ? "asleep" : "running",
        refused: why,
        ...over,
      }),
      budget: null,
      gone: null,
    });
  const up = on("running");
  assert.deepEqual([up.label, up.at, up.live], ["Failed", 9, true]);
  assert.match(up.why ?? "", /Claude refused its last turn: too large/);
  assert.equal(up.refused, "wake");
  // Taking no messages either: why it does nothing comes first, and only starting it again helps.
  const deaf = on("unheard");
  assert.equal(deaf.label, "Failed");
  assert.equal(deaf.unheard, undefined);
  assert.equal(deaf.refused, "restart");
  // Asked again, a model that isn't there still isn't.
  const lacks = { ...why, cause: "no-model" } as const;
  assert.equal(on("running", { refused: lacks }).refused, "model");
  assert.equal(on("unheard", { refused: lacks }).refused, "model");
  // A question open there comes before it.
  assert.equal(
    on("running", { asking: { for: "input needed", since: 7 } }).label,
    "Waiting for you",
  );
  // Another session's says nothing of this one.
  assert.equal(on("running", { id: "s0" }).refused, undefined);
});

void test("a refused key is told from its other failures, asleep or ended, so its page can say where a new one goes", () => {
  const why = {
    cause: "key-refused",
    why: "Claude refused its key or sign-in: save a new one, and it goes on by itself",
    until: null,
    next: "restart",
    detail: null,
  } as const;
  assert.equal(asleep(why).keyRefused, true);
  assert.equal(asleep({ ...why, cause: "turn-refused" }).keyRefused, undefined);
  const saved = asleep({ ...why, cause: "sign-in-refused" });
  assert.deepEqual([saved.keyRefused, saved.signInRefused], [undefined, true]);
});

void test("One that stopped getting messages is given twenty minutes to get them again by itself", () => {
  const minutes = (n: number) => soonBackWords(0, n * 60_000);
  assert.match(minutes(19) ?? "", /by themselves within minutes/);
  assert.equal(minutes(20), null);
});

void test("Restart says what it keeps, and a session that couldn't go on with its conversation says so for a day", () => {
  assert.equal(
    restartWords("tern", false),
    "Restart stops the step tern is on and anything it left running. Its files stay, and it goes on with the same conversation.",
  );
  assert.match(restartWords("tern", true), /begins a fresh conversation/);
  const s = { resumes: "s1", resumed: false, freshWhy: null, startedAt: 1_000 };
  assert.equal(
    beganFresh("tern", s, 2_000),
    "tern couldn't go on with its last conversation, so it began a fresh one, on the same goal.",
  );
  assert.match(
    beganFresh(
      "tern",
      { ...s, freshWhy: "its folder had been cleared away" },
      2_000,
    ) ?? "",
    /conversation \(its folder had been cleared away\), so/,
  );
  assert.equal(beganFresh("tern", s, 86_401_000), null);
  // Going on with it, or not yet known, or a start that never meant to.
  assert.equal(beganFresh("tern", { ...s, resumed: true }, 2_000), null);
  assert.equal(beganFresh("tern", { ...s, resumed: null }, 2_000), null);
  assert.equal(beganFresh("tern", { ...s, resumes: null }, 2_000), null);
});

void test("a start that failed before Claude Code ran says what was wrong, so it isn't only pressed again", () => {
  const failed = (said: string, lastOn?: string) =>
    agentState({
      ...(lastOn === undefined ? {} : { lastOn }),
      compact: { state: "none", since: null, session: null },
      newest: Object.assign(session(null), {
        state: "ended",
        endedAt: 9,
        endedBy: null,
        endedWhy: said,
        stopCause: "start-failed",
        place: "codespace",
        deletedWith: null,
      }),
      budget: null,
      gone: null,
    });
  const s = failed("failed: the key isn't in the form of\nAnthropic's keys.");
  assert.equal(s.label, "Failed");
  assert.equal(
    s.why,
    "Couldn't start: the key isn't in the form of Anthropic's keys",
  );
  assert.ok((failed(`failed: ${"x".repeat(900)}`).why ?? "").length < 430);
  // Its computer by name, and none of Claude Code's own error.
  assert.equal(
    failed(
      "failed: Claude Code has stopped answering on this computer. Restart the computer, then start the agent again. (Claude Code said: exit code 1",
      "studio",
    ).why,
    "Couldn't start: Claude Code has stopped answering on studio. Restart the computer studio, then start the agent again",
  );
});
