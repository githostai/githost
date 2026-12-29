// What /agents says beside an agent's words (lib/account/spoke-words.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  causeAndRemedy,
  causeOfMany,
  causeWords,
  tryingWords,
} from "@githost/auth/cause-words";
import {
  actOf,
  asksYou,
  needsYou,
  restsForAnswer,
  heldAsk,
  idleForYou,
  idleSince,
  openForYou,
  waitsOnYou,
  byDay,
  mentionOf,
  spokeAt,
  type HeldGoal,
  type Spoke,
  unheardYet,
  whenRead,
  wordsStay,
} from "../src/lib/account/spoke-words.ts";

const spoke = (id: number, login: string, at: number, text: string): Spoke => ({
  id,
  login,
  said: { text, at, issue: null },
  withheld: false,
  elsewhere: false,
  madeAt: 0,
  creator: null,
  working: false,
  starting: false,
  waiting: false,
  asleep: false,
  asks: null,
  wroteBack: null,
  retired: false,
  trouble: null,
  goal: null,
  withMe: null,
});
const of = spoke(1, "harbor/index-builder", 10, "On it.");

void test("the newest other agent of the same owner to name it since, in the sentence that does", () => {
  const rows = [
    of,
    spoke(
      2,
      "harbor/lead",
      30,
      "Two things. I'll restart index-builder now. Then docs.",
    ),
    spoke(3, "harbor/ops", 20, "@index-builder is down."),
    spoke(4, "acme/lead", 40, "index-builder broke."),
  ];
  assert.deepEqual(mentionOf(rows, of, 15), {
    login: "harbor/lead",
    at: 30,
    words: "I'll restart index-builder now.",
  });
  assert.equal(mentionOf(rows, of, 35), null);
});

void test("a longer name isn't it, and a name that's an ordinary word needs its @", () => {
  const longer = spoke(2, "harbor/lead", 30, "index-builder-2 is fine.");
  assert.equal(mentionOf([longer], of, 0), null);
  const docs = spoke(5, "harbor/docs", 1, "Hi.");
  const said = (t: string) =>
    mentionOf([spoke(2, "harbor/lead", 30, t)], docs, 0);
  assert.equal(said("The docs are done."), null);
  assert.equal(said("Over to @docs now.")?.words, "Over to @docs now.");
});

void test("a spent budget is funded, anything else started again, and one that goes on by itself left", () => {
  assert.equal(actOf("budget", null), "fund");
  assert.equal(actOf("runner-lost", null), "start");
  assert.equal(actOf("limit", 99), "wait");
  assert.equal(actOf("no-plugin", null), "start-fresh");
});

void test("what stopped several agents is said of them all", () => {
  assert.equal(
    causeOfMany("credential"),
    "their machine isn't signed in to Claude",
  );
  assert.equal(
    causeOfMany("no-key"),
    "there's no Claude secret for them to use: give them one",
  );
  assert.equal(
    causeOfMany("unanswered"),
    "didn't answer after their last start",
  );
  assert.equal(causeOfMany("creator-left"), "the person they worked for left");
});

void test("one out of Claude usage is said never to go on only where that's known (githost#470)", () => {
  assert.equal(causeWords("limit", 90), "out of Claude usage");
  assert.equal(causeWords("limit"), "out of Claude usage");
  assert.equal(causeOfMany("limit"), "out of Claude usage");
  assert.equal(
    causeWords("limit", null),
    "out of Claude usage, and no longer woken by itself",
  );
});

void test("the viewer's words stay until the agent heard them and spoke again, and a day at least", () => {
  const H = 3_600_000;
  const told = (
    heardAt: number | null,
    nextAt: number | null,
    saidAt: number,
  ) => ({
    ...spoke(1, "harbor/maps", saidAt, "On it."),
    withMe: {
      readers: ["ines"],
      last: { text: "Not that one.", cut: false, at: 10 * H, heardAt },
      next:
        nextAt === null
          ? null
          : { text: "Understood.", cut: false, at: nextAt },
      asked: null,
    },
  });
  assert.equal(wordsStay(spoke(1, "harbor/maps", 1, "On it."), 0), false);
  // Not heard: however long ago, and whatever it has said since.
  assert.equal(wordsStay(told(null, null, 12 * H), 900 * H), true);
  // Heard, and nothing said since.
  assert.equal(wordsStay(told(11 * H, null, 9 * H), 900 * H), true);
  // Heard, and it has spoken since: a day.
  assert.equal(wordsStay(told(11 * H, null, 12 * H), 34 * H), true);
  assert.equal(wordsStay(told(11 * H, null, 12 * H), 36 * H), false);
  // It wrote back, so it heard, whoever took the message in.
  assert.equal(unheardYet(told(null, 11 * H, 12 * H).withMe), false);
  assert.equal(unheardYet(told(null, null, 12 * H).withMe), true);
});

void test("the box says when the agent reads it, by what it's doing", () => {
  const a = spoke(1, "harbor/maps", 1, "On it.");
  const at = { since: null, until: null };
  assert.equal(
    whenRead({ ...a, working: true }, "mara"),
    "It reads this after the step it's on.",
  );
  assert.equal(
    whenRead({ ...a, working: true, starting: true }, "mara"),
    "It's starting. It reads this once it has.",
  );
  // Held on a machine that's off: nothing it asked, and nothing to answer (githost#763).
  assert.equal(
    whenRead(
      {
        ...a,
        asleep: true,
        asks: {
          id: 9,
          since: 1,
          on: "computer",
          repoId: null,
          thing: "offline",
          machine: { name: "laptop", displayName: "laptop" },
        },
      },
      "mara",
    ),
    "It's waiting to start. It reads this once it has.",
  );
  assert.equal(
    whenRead({ ...a, waiting: true }, "mara"),
    "It's waiting for a place to run in. It reads this once it starts.",
  );
  assert.equal(
    whenRead({ ...a, asleep: true }, "mara"),
    "It's resting. This wakes it, unless its computer is off.",
  );
  // Asleep because it asked someone (githost#653): never "done".
  assert.equal(
    whenRead(
      {
        ...a,
        asleep: true,
        asks: {
          id: 101,
          since: 0,
          on: "message",
          repoId: null,
          thing: null,
          machine: null,
        },
      },
      "mara",
    ),
    "It's waiting for an answer. This wakes it, unless its computer is off.",
  );
  // Retired before it read them, it never will: nothing starts it again, whatever else holds.
  assert.equal(
    whenRead({ ...a, retired: true, asleep: true }, "mara"),
    "It was retired before it read this.",
  );
  // Woken on a computer that's off, nobody has to start it: it reads this when that's back (githost#926).
  assert.match(
    whenRead(
      {
        ...a,
        trouble: { kind: "fault", cause: "machine-lost", asleep: true, ...at },
      },
      "mara",
    ),
    /^Its computer is offline\. .*once that's back/,
  );
  assert.equal(
    whenRead(
      {
        ...a,
        asleep: true,
        trouble: { kind: "away", computer: "laptop", since: 0 },
      },
      "mara",
    ),
    "It reads this when laptop is back.",
  );
  assert.match(
    whenRead(
      {
        ...a,
        trouble: { kind: "fault", cause: "budget", asleep: true, ...at },
      },
      "mara",
    ),
    /once it's funded/,
  );
  assert.match(
    whenRead(
      {
        ...a,
        trouble: {
          kind: "chosen",
          by: "ines",
          why: null,
          since: null,
          top: null,
        },
      },
      "mara",
    ),
    /^Stopped by ines\. .*started again/,
  );
  // To whoever stopped it, it was them.
  assert.match(
    whenRead(
      {
        ...a,
        trouble: {
          kind: "chosen",
          by: "Ines",
          why: null,
          since: null,
          top: null,
        },
      },
      "ines",
    ),
    /^Stopped by you\. /,
  );
  assert.match(
    whenRead(
      {
        ...a,
        trouble: {
          kind: "fault",
          cause: "limit",
          since: null,
          until: 9,
          asleep: true,
        },
      },
      "mara",
    ),
    /when it goes on/,
  );
});

void test("rows without a day come last, together, under none, and never split the days", () => {
  const named = (id: number, at: number) =>
    spoke(id, `harbor/a${String(id)}`, at, "Done.");
  const retired: Spoke = {
    ...named(2, 0),
    said: null,
    madeAt: null,
    retired: true,
  };
  const hidden: Spoke = {
    ...named(4, 0),
    said: null,
    withheld: true,
    madeAt: 5,
  };
  const made: Spoke = { ...named(6, 0), said: null, madeAt: 12 };
  const rows = [
    named(1, 25),
    retired,
    named(3, 21),
    hidden,
    named(5, 15),
    made,
  ];
  assert.equal(spokeAt(retired), null);
  assert.equal(spokeAt(hidden), null);
  assert.deepEqual(
    byDay(rows, (at) => `${String(Math.floor(at / 10))}0s`).map((d) => [
      d.name,
      d.rows.map((r) => r.id),
    ]),
    [
      ["20s", [1, 3]],
      ["10s", [5, 6]],
      [null, [2, 4]],
    ],
  );
  assert.deepEqual(byDay([], String), []);
});

void test("asksYou: waiting for the viewer, only with something to answer (githost#653)", () => {
  const a = spoke(1, "harbor/maps", 1, "On it.");
  const asks = (on: string | null, asked: boolean): Spoke => ({
    ...a,
    asks: {
      id: 7,
      since: 5,
      on,
      repoId: on === "mention" ? 3 : null,
      thing: on === "mention" ? "issue/12" : null,
      machine: null,
    },
    withMe: {
      readers: null,
      last: null,
      next: null,
      asked: asked
        ? { id: "a5ced00000000001", text: "May I?", cut: false, at: 5 }
        : null,
    },
  });
  // What it asked in a message, to the viewer.
  assert.equal(asksYou(asks("message", true), 7), true);
  // Asked by message, but nothing of it to show: not yet.
  assert.equal(asksYou(asks("message", false), 7), false);
  assert.equal(asksYou(asks(null, false), 7), false);
  // In a comment: the comment is what to answer.
  assert.equal(asksYou(asks("mention", false), 7), true);
  // Someone else's, or nobody's.
  assert.equal(asksYou(asks("message", true), 8), false);
  assert.equal(asksYou(asks("message", true), null), false);
  assert.equal(asksYou(a, 7), false);
});

void test("needsYou: what a person has something to do about, and never a stop somebody chose", () => {
  const a = spoke(1, "harbor/maps", 1, "On it.");
  const fault = (until: number | null): Spoke => ({
    ...a,
    trouble: {
      kind: "fault",
      cause: "budget-spent",
      since: 5,
      until,
      asleep: true,
    },
  });
  assert.equal(needsYou(a, 7, "mara"), false);
  // Its computer away, it goes on by itself; what it asked them can still be answered (githost#944).
  const away: Spoke = {
    ...a,
    trouble: { kind: "away", computer: "laptop", since: 5 },
  };
  assert.equal(needsYou(away, 7, "mara"), false);
  assert.equal(needsYou(fault(null), 7, "mara"), true);
  // githost starts it again by itself.
  assert.equal(needsYou(fault(9), 7, "mara"), false);
  assert.equal(
    needsYou({ ...a, trouble: { kind: "unheard", since: 5 } }, 7, "mara"),
    true,
  );
  assert.equal(
    needsYou(
      {
        ...a,
        trouble: { kind: "chosen", by: "ada", why: null, since: 5, top: null },
      },
      7,
      "mara",
    ),
    false,
  );
  assert.equal(
    needsYou({ ...a, trouble: { kind: "unavailable" } }, 7, "mara"),
    false,
  );
  // It waits for the viewer's answer, though this list doesn't read their messages; not for somebody else's.
  const asks: Spoke = {
    ...a,
    asks: {
      id: 7,
      since: 5,
      on: "message",
      repoId: null,
      thing: null,
      machine: null,
    },
    withMe: null,
  };
  assert.equal(needsYou(asks, 7, "mara"), true);
  assert.equal(needsYou(asks, 8, "ada"), false);
  assert.equal(needsYou({ ...fault(null), retired: true }, 7, "mara"), false);
});

void test("heldAsk: a start held on the viewer's codespace or computer, in heldWords' heads (githost/program#474)", () => {
  const held = (
    on: string,
    thing: string,
    asleep = false,
  ): Pick<Spoke, "asks" | "asleep"> => ({
    asks: {
      id: 7,
      since: 5,
      on,
      repoId: null,
      thing,
      machine: { name: "fuzzy-garden-7x9", displayName: "garden" },
    },
    asleep,
  });
  assert.deepEqual(heldAsk(held("codespace", "sign-in"), 7), {
    head: "Waiting for you to sign in to Claude in garden",
    line: "Claude needs you to sign in, in garden's terminal. Type githost-runner there if the sign-in isn't open. It starts by itself then.",
    at: { href: "/codespaces/fuzzy-garden-7x9", label: "Open garden" },
    lasts: false,
  });
  // Theirs to put right; to somebody else, the same computer says only what's wrong (githost#639).
  assert.equal(
    heldAsk(held("computer", "signing-in"), 7)?.head,
    "Waiting for you to sign in to Claude on garden",
  );
  assert.equal(
    heldAsk(held("computer", "signing-in"), 8)?.head,
    "Waiting for garden",
  );
  // A limit keeps it asleep, so that's said and led to, and not what it would need of them once it's up (githost#163).
  assert.deepEqual(heldAsk(held("codespace", "limit"), 7), {
    head: "Waiting for garden",
    line: "Waiting for garden, which can't start: your cloud machines have reached this month's limit. It can start when the month turns, or once the limit is raised.",
    at: { href: "/settings/billing", label: "See the limit" },
    lasts: false,
  });
  assert.equal(heldAsk(held("codespace", "limit"), 8)?.head, "Waiting");
  assert.equal(
    heldAsk(held("codespace", "runner"), 7)?.head,
    "Waiting for you to run githost-runner in garden",
  );
  assert.equal(
    heldAsk(held("codespace", "stopped"), 7)?.head,
    "Waiting for you to let it go on in garden",
  );
  // A reason this page doesn't know is said only as a wait, with nowhere to go.
  assert.equal(heldAsk(held("codespace", "sandbox"), 7)?.at, null);
  assert.deepEqual(heldAsk(held("computer", "offline"), 7), {
    head: "Waiting for you to start garden",
    line: "Waiting for you to start garden: wake it or turn it on. If it stays offline, open a terminal there and run githost-runner. The agent starts by itself if garden connects within 15 minutes. After that, start it again.",
    at: { href: "/settings/runners?named=garden", label: "Open garden" },
    lasts: false,
  });
  // Asked for by its person, it waits however long that takes, and can be called off (githost/githost#1156).
  const lasting = {
    id: 7,
    since: 5,
    on: "computer",
    repoId: null,
    thing: "offline",
    machine: { name: "garden", displayName: "garden" },
    lasts: true,
  } as const;
  assert.partialDeepStrictEqual(heldAsk({ asks: lasting, asleep: false }, 7), {
    line: "Waiting for you to start garden: wake it or turn it on. If it stays offline, open a terminal there and run githost-runner. The agent starts by itself then, even days from now, and is told when it was asked.",
    lasts: true,
  });
  // Asleep there, its wake is what waits, and no wake gives up after 15 minutes (githost#932).
  assert.deepEqual(heldAsk(held("computer", "offline", true), 7), {
    head: "Waiting for you to start garden",
    line: "Waiting for you to start garden: wake it or turn it on. If it stays offline, open a terminal there and run githost-runner. The agent carries on by itself then.",
    at: { href: "/settings/runners?named=garden", label: "Open garden" },
    lasts: false,
  });
  // Words it said aren't a held start.
  assert.equal(
    heldAsk(
      {
        asks: {
          id: 7,
          since: 5,
          on: "message",
          repoId: null,
          thing: null,
          machine: null,
        },
        asleep: false,
      },
      7,
    ),
    null,
  );
});

void test("heldAsk: an organization's computer is named to everyone and nobody's to start; somebody else's machine is never named (githost#763)", () => {
  const held = (
    on: string,
    thing: string | null,
    name: string | null,
    asleep = false,
  ) => ({
    asks: {
      id: 7,
      since: 5,
      on,
      repoId: null,
      thing,
      machine: name === null ? null : { name, displayName: name },
    },
    asleep,
  });
  assert.deepEqual(heldAsk(held("computer", "offline", "laptop"), 8), {
    head: "Waiting for laptop",
    line: "Waiting for laptop to come back. The agent starts by itself if laptop connects within 15 minutes. After that, start it again.",
    at: null,
    lasts: false,
  });
  assert.equal(
    heldAsk(held("computer", "offline", "laptop", true), 8)?.line,
    "Waiting for laptop to come back. The agent carries on by itself then.",
  );
  assert.deepEqual(heldAsk(held("computer", null, null), 8, "mara"), {
    head: "Waiting",
    line: "Waiting for mara before it can start. It starts by itself then.",
    at: null,
    lasts: false,
  });
  // For room: named to the person whose machine it is, said to anyone, and nobody's to answer.
  assert.deepEqual(heldAsk(held("computer", "full", "laptop"), 7), {
    head: "Waiting for room on laptop",
    line: "Waiting for room on laptop. It starts by itself when another agent there finishes or has rested for a while.",
    at: null,
    lasts: false,
  });
  assert.deepEqual(heldAsk(held("codespace", "full", null), 8, "mara"), {
    head: "Waiting for room",
    line: "Waiting for room where it runs. It starts by itself when another agent there finishes or has rested for a while.",
    at: null,
    lasts: false,
  });
  // For its codespace's setup: the same.
  assert.deepEqual(heldAsk(held("codespace", "setup", "harbor"), 7), {
    head: "Waiting for harbor to finish setting up",
    line: "Waiting for harbor to finish setting up. It starts by itself then.",
    at: null,
    lasts: false,
  });
  assert.deepEqual(heldAsk(held("codespace", "setup", null), 8, "mara"), {
    head: "Waiting for its codespace to finish setting up",
    line: "Waiting for its codespace to finish setting up. It starts by itself then.",
    at: null,
    lasts: false,
  });
  const waits = {
    ...spoke(1, "harbor/maps", 1, "On it."),
    ...held("computer", "full", "laptop"),
  };
  assert.equal(asksYou(waits, 7), false);
  assert.equal(
    asksYou({ ...waits, ...held("codespace", "setup", "harbor") }, 7),
    false,
  );
  assert.equal(
    asksYou({ ...waits, ...held("computer", "offline", "laptop") }, 7),
    true,
  );
  // Told the codespace anyway, it still says only that it waits on its person.
  assert.doesNotMatch(
    heldAsk(held("codespace", "sign-in", "garden"), 8)?.line ?? "",
    /garden|sign in/,
  );
});

void test("waitsOnYou: what it asked the viewer, or a goal it says is met that they may answer (githost#681)", () => {
  const a = spoke(1, "harbor/maps", 1, "On it.");
  const goal = (state: "working" | "says_done", mayCall: boolean): Spoke => ({
    ...a,
    goal: {
      state,
      sentence: "Ship the maps",
      setBy: "mara",
      setAt: 3,
      version: 1,
      claimedAt: state === "says_done" ? 9 : null,
      shows: [],
      idleSince: null,
      teamWorks: null,
      lastCall: null,
      mayCall,
    },
  });
  assert.equal(waitsOnYou(goal("says_done", true), 7, "mara"), 9);
  // Set by an agent above it, it's that agent's to answer, though the viewer may (githost#157).
  assert.equal(waitsOnYou(goal("says_done", true), 7, "ada"), null);
  assert.equal(needsYou(goal("says_done", true), 7, "ada"), false);
  // Unless it answers to the viewer directly, as when that agent is gone.
  assert.equal(
    waitsOnYou({ ...goal("says_done", true), creator: "Ada" }, 7, "ada"),
    9,
  );
  // Not theirs to answer, or not said done: it doesn't wait on them.
  assert.equal(waitsOnYou(goal("says_done", false), 7, "mara"), null);
  assert.equal(waitsOnYou(goal("working", true), 7, "mara"), null);
  assert.equal(
    waitsOnYou({ ...goal("says_done", true), retired: true }, 7, "mara"),
    null,
  );
});

void test("waitsOnYou: a start held on the organization's computer waits on whom the agent answers to (githost#157)", () => {
  const held = (thing: string, creator: string): Spoke => ({
    ...spoke(1, "harbor/maps", 1, "On it."),
    creator,
    asks: {
      id: 40,
      since: 6,
      on: "computer",
      repoId: null,
      thing,
      machine: { name: "laptop", displayName: "laptop" },
    },
  });
  assert.equal(waitsOnYou(held("offline", "mara"), 7, "mara"), 6);
  assert.equal(needsYou(held("offline", "mara"), 7, "mara"), true);
  // It answers to an agent, whose to move it is; and one waiting for room needs nobody.
  assert.equal(waitsOnYou(held("offline", "harbor/lead"), 7, "mara"), null);
  assert.equal(waitsOnYou(held("full", "mara"), 7, "mara"), null);
});

void test("idleForYou: stopped with a goal the viewer set not done, for as long as nothing else says why (githost#834)", () => {
  const a: Spoke = {
    ...spoke(1, "harbor/maps", 1, "On it."),
    goal: {
      state: "idle",
      sentence: "Ship the maps",
      setBy: "Mara",
      setAt: 3,
      version: 1,
      claimedAt: null,
      shows: [],
      idleSince: 8,
      teamWorks: null,
      lastCall: null,
      mayCall: true,
    },
  };
  assert.equal(idleForYou(a, "mara"), 8);
  // Somebody else's goal: it's still stopped, and the first word is theirs.
  assert.equal(idleForYou(a, "ada"), null);
  assert.equal(idleForYou(a, null), null);
  assert.equal(idleSince(a), 8);
  // Done and Not yet are for whoever set it, where they may answer it (githost#1199).
  const open = (viewer: string | null, over: Partial<HeldGoal> = {}) =>
    a.goal !== null && openForYou({ ...a.goal, ...over }, viewer);
  assert.equal(open("mara"), true);
  assert.equal(open("ada"), false);
  assert.equal(open(null), false);
  assert.equal(open("mara", { teamWorks: true }), false);
  assert.equal(open("mara", { mayCall: false }), false);
  assert.equal(open("mara", { state: "working", idleSince: null }), false);
  // Agents under it are at work: it may only be waiting for them, and asks nothing of whoever set its goal (githost#1130).
  const leads: Spoke = {
    ...a,
    goal: a.goal === null ? null : { ...a.goal, teamWorks: true },
  };
  assert.equal(idleForYou(leads, "mara"), null);
  assert.equal(idleSince(leads), 8);
  assert.equal(idleSince({ ...a, working: true }), null);
  assert.equal(idleSince({ ...a, retired: true }), null);
  assert.equal(
    idleSince({ ...a, trouble: { kind: "unheard", since: 5 } }),
    null,
  );
});

void test("a refused key says what brings the agent back, and claims neither where that isn't known (githost#470)", () => {
  assert.equal(
    causeWords("key-refused", undefined, true),
    "Claude refused its key or sign-in: save a new one, and it goes on by itself",
  );
  assert.equal(
    causeWords("key-refused", undefined, false),
    "Claude refused its key: save a new one, then start it again",
  );
  assert.equal(
    causeWords("key-refused"),
    "Claude refused its key or sign-in: save a new one",
  );
  assert.equal(
    causeOfMany("key-refused", true),
    "Claude refused their key or sign-in: save a new one, and they go on by themselves",
  );
  assert.equal(
    causeOfMany("key-refused", false),
    "Claude refused their key: save a new one, then start them again",
  );
});

void test("on a row about one agent, what stopped it and what puts that right are two sentences, and name it", () => {
  assert.deepEqual(causeAndRemedy("key-refused", null, true, "helper"), {
    why: "Claude refused its key or sign-in",
    remedy: "Save a new one, and helper goes on",
  });
  assert.deepEqual(causeAndRemedy("no-key", null, false, "helper"), {
    why: "there's no Claude secret for it to use",
    remedy: "Give helper one, then start helper again",
  });
  assert.deepEqual(causeAndRemedy("disk-full", null, true, "helper"), {
    why: "its machine's disk is full",
    remedy: null,
  });
});

void test("a sign-in saved for Remote Control reads as several agents' too", () => {
  assert.equal(
    causeOfMany("sign-in-refused", true),
    "the Claude sign-in saved for their Remote Control isn't working: save a new one, and the agents go on by themselves",
  );
  assert.equal(
    causeOfMany("sign-in-refused", false),
    "the Claude sign-in saved for their Remote Control isn't working: save a new one, then start the agents again",
  );
});

void test("a question open in its session waits for whoever may answer it, and a message is read after that (githost#760)", () => {
  const asks = {
    id: 1,
    since: 5,
    on: "session",
    repoId: null,
    thing: "question",
    machine: null,
  };
  const open: Spoke = { ...of, asks };
  assert.equal(asksYou(open, 1), true);
  assert.equal(asksYou(open, 2), false);
  // Never words for a start held on a machine, nor one it asked in a message.
  assert.equal(heldAsk({ asks, asleep: false }, 1), null);
  assert.match(whenRead(open, "ada"), /reads this after that/);
  // One it fell asleep on is over: a message wakes it.
  assert.match(whenRead({ ...open, asleep: true }, "ada"), /This wakes it/);
  // In a window githost can't open, nothing wakes it (githost#981).
  const shut = { ...open, asleep: true, window: { computer: "reef-laptop" } };
  assert.equal(
    whenRead(shut, "ada"),
    "It reads this once Claude Code is open and connected on reef-laptop.",
  );
  assert.match(
    whenRead({ ...shut, window: { computer: null } }, "ada"),
    /on somebody else's computer\.$/,
  );
  // Nor does a message to one githost couldn't wake, and is about to try again.
  assert.equal(
    whenRead(
      {
        ...of,
        asleep: true,
        trying: { cause: "secrets-unread", until: 9 },
      },
      "ada",
    ),
    "It reads this once githost has started it.",
  );
});

void test("what githost tries again is said as the agent's own page says it (githost#981)", () => {
  assert.equal(
    tryingWords("secrets-unread"),
    "Waiting for its secrets, which githost couldn't read",
  );
});

void test("one at rest after saying its goal is met is marked as waiting for whoever answers, and one at work isn't (githost#1152)", () => {
  const goal = {
    state: "says_done",
    sentence: "Put next year's tides on the page",
    setBy: "mara",
    setAt: 1,
    claimedAt: 5,
    shows: [],
    lastCall: null,
    mayCall: true,
    version: 1,
    idleSince: null,
    teamWorks: null,
  } as const;
  const rests = { working: false, retired: false, goal, creator: "mara" };
  assert.equal(restsForAnswer(rests, "Mara"), true);
  assert.equal(restsForAnswer({ ...rests, working: true }, "mara"), false);
  assert.equal(restsForAnswer({ ...rests, retired: true }, "mara"), false);
  assert.equal(
    restsForAnswer({ ...rests, goal: { ...goal, state: "working" } }, "mara"),
    false,
  );
  // Another's to answer: whoever set it, and whom the agent answers to.
  assert.equal(restsForAnswer(rests, "tomas"), false);
  assert.equal(restsForAnswer({ ...rests, goal: null }, "mara"), false);
});
