// The reach line's words (lib/reach.ts): which mentions read, what each state says, and when the
// agent reads the comment, the same whoever writes it; there's no choice to make.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  markWords,
  askedByName,
  cantLook,
  assignedPieces,
  goalIsHere,
  mentionIds,
  mentions,
  moreWords,
  nextPieces,
  nowWords,
  openedFor,
  openingPieces,
  readersOf,
  soonestFirst,
  statePieces,
  unheardPieces,
  unreadPieces,
  waitersOf,
  type Hears,
  type ReachHere,
  type ReachRead,
} from "../src/lib/reach.ts";
import { hearsHere } from "../src/lib/hears.ts";
import type { User } from "../src/lib/collab.ts";
import { assignedAgents } from "../src/lib/repo/assigned.ts";

const read = (over: Partial<ReachRead> = {}): ReachRead => ({
  login: "ines/builder-7",
  state: "working",
  goal: null,
  owner: "ines",
  funder: "ines",
  manage: false,
  can_start: false,
  starting: false,
  halted: false,
  held: null,
  limited_until: null,
  starts_again: false,
  unheard_since: null,
  offline: null,
  asks: false,
  ...over,
});
const words = (login: string, r: ReachRead, here: ReachHere | null) =>
  login +
  statePieces(login, r, here, "ines")
    .map((p) => p.text)
    .join("");
const issue: ReachHere = { kind: "issue", repo: "acme/orbit", number: 12 };
const pull: ReachHere = { kind: "pull", repo: "acme/atlas", number: 11 };

void test("mentions: an agent by its whole name, in prose, complete, once each, in order", () => {
  assert.deepEqual(
    mentions(
      "@ines/builder-7 hold the push. @Ines/Scout, re-run. @ines/builder-7 again.",
    ),
    ["ines/builder-7", "ines/scout"],
  );
  assert.deepEqual(mentions("@ada/v1.2."), ["ada/v1.2"]);
  // Still being typed: nothing follows the name yet.
  assert.deepEqual(mentions("thanks @ines/"), []);
  assert.deepEqual(mentions("thanks @ines/build"), []);
  assert.deepEqual(mentions("thanks @ines/builder-7 "), ["ines/builder-7"]);
});

void test("mentions: a name with no owner too, which the read takes as the repository owner's agent", () => {
  assert.deepEqual(mentions("@builder-7 hold the push. @Scout, re-run."), [
    "builder-7",
    "scout",
  ]);
  assert.deepEqual(mentions("thanks @build"), []);
});

void test("mentions: an agent by its full login, a person's or an organization's", () => {
  assert.deepEqual(
    mentions(
      "@ines/builder-7 hold the push. @acme/scout.v2, re-run. Ask @Ines/Builder-7.",
    ),
    ["ines/builder-7", "acme/scout.v2"],
  );
  // Still being typed, after the owner or within the name: nothing yet.
  assert.deepEqual(mentions("thanks @ines/"), []);
  assert.deepEqual(mentions("thanks @ines/build"), []);
  assert.deepEqual(mentions("thanks @ines/builder-7 "), ["ines/builder-7"]);
});

void test("mentions: never in code, a fence or a quote, nor an email or a path", () => {
  const draft = [
    "`@ines/inline` code",
    "```",
    "@ines/fenced here",
    "```",
    "> @ines/quoted said",
    "mail me@example.com and see a/@b ",
    "@ines/real one",
  ].join("\n");
  assert.deepEqual(mentions(draft), ["ines/real"]);
});

void test("the goal is 'this issue' only on its own issue, never on a pull request", () => {
  const g = {
    repo: "acme/orbit",
    number: 12,
    title: "Reverse geocoding GA",
  };
  assert.equal(goalIsHere(g, issue), true);
  assert.equal(
    words("ines/builder-7", read({ goal: g }), issue),
    "ines/builder-7 is working on this issue. It reads this after the step it's on.",
  );
  const six = {
    repo: "acme/atlas",
    number: 6,
    title: "Queries with diacritics return 404",
  };
  assert.equal(goalIsHere(six, { ...pull, number: 6 }), false);
  assert.equal(
    words("ines/builder-7", read({ goal: six }), pull),
    "ines/builder-7 is working on Queries with diacritics return 404 #6. It reads this after the step it's on.",
  );
  // From another repository, the reference names its repository, as GitHub writes one.
  assert.equal(
    words("ines/builder-7", read({ goal: six }), {
      ...pull,
      repo: "acme/orbit",
    }),
    "ines/builder-7 is working on Queries with diacritics return 404 acme/atlas#6. It reads this after the step it's on.",
  );
  assert.equal(
    words("ines/builder-7", read(), pull),
    "ines/builder-7 is working. It reads this after the step it's on.",
  );
});

void test("a mention asks it to look now, and the line says what that does", () => {
  assert.equal(
    words("ines/builder-7", read(), null),
    "ines/builder-7 is working. It reads this after the step it's on.",
  );
  assert.equal(
    words("ines/scout", read({ state: "asleep" }), null),
    "ines/scout is resting. It wakes, and reads this first.",
  );
  // Running with nothing taking its messages: no step of it ends in reading this.
  const unheard = { unheard_since: "2026-12-23T09:00:00Z" };
  assert.equal(
    words("ines/scout", read(unheard), null),
    "ines/scout is running, but it isn't taking what's sent to it. It reads this once it's taking messages again.",
  );
  assert.equal(
    words("ines/scout", read({ ...unheard, manage: true }), null),
    "ines/scout is running, but it isn't taking what's sent to it. It reads this once it's taking messages again. Restart it…",
  );
  // With a question of its own open, that's what it waits for.
  assert.equal(
    words("ines/scout", read({ asks: true, manage: true }), null),
    "ines/scout is waiting for an answer. It reads this once it has one. See its question…",
  );
  // On a person's own machine githost can't wake it, so the line doesn't say it does.
  assert.equal(
    words("ines/scout", read({ state: "away" }), null),
    "ines/scout is resting. It reads this when Claude Code is next opened on its machine.",
  );
  // On a computer that's off, nothing wakes it before that's back.
  assert.equal(
    words(
      "ines/scout",
      read({ state: "asleep", offline: { computer: "cedar" } }),
      null,
    ),
    "ines/scout is resting, and its computer, cedar, is offline. It reads this once that's back.",
  );
  // Stopped or out of budget, a mention can't reach it now.
  assert.equal(
    words("ines/planner", read({ state: "stopped" }), null),
    "ines/planner isn't running. It reads this when you start it.",
  );
});

void test("a comment not read yet says why, and nothing where it's only on its way", () => {
  const why = (over: Partial<ReachRead>) =>
    unreadPieces("ines/scout", read(over), "ines")
      ?.map((p) => p.text)
      .join("") ?? null;
  assert.equal(why({}), null);
  assert.equal(why({ state: "asleep" }), null);
  // Its computer is off (githost#1089): the name is what its person would look for.
  assert.equal(
    why({ state: "asleep", offline: { computer: "cedar" } }),
    ". Its computer, cedar, is offline. Once it's on and connected, scout goes on.",
  );
  assert.equal(
    why({ state: "asleep", offline: { computer: null } }),
    ". Its computer is offline, and scout goes on once that's back.",
  );
  assert.equal(
    why({ state: "stopped", manage: true }),
    ". scout isn't running, and reads it when it next starts. Start it…",
  );
  assert.equal(why({ state: "stopped", starting: true }), null);
  const unheard = { unheard_since: "2026-12-23T09:00:00Z" };
  assert.equal(why(unheard), ". scout isn't taking what's sent to it.");
  assert.equal(
    why({ ...unheard, manage: true }),
    ". scout isn't taking what's sent to it. Restart it…",
  );
  assert.equal(
    why({ asks: true }),
    ". scout is waiting for an answer to a question first.",
  );
  assert.equal(
    why({ state: "exhausted", manage: true }),
    ". scout is out of budget. Fund it…",
  );
  assert.equal(
    why({ state: "away" }),
    ". scout reads it when Claude Code is next opened on its machine.",
  );
  assert.match(
    why({ state: "asleep", limited_until: "2026-12-23T21:00:00Z" }) ?? "",
    /^\. scout is waiting for its Claude usage limit, which resets \.$/,
  );
  assert.equal(
    unreadPieces(
      "ines/scout",
      { login: "ines/scout", state: "uncertain", owner: "ines" },
      "maya",
    ),
    null,
  );
});

void test("stopped and out of budget: Start it… and Fund it… only for its person or chain", () => {
  assert.equal(
    words(
      "ines/planner",
      read({ state: "stopped", halted: true, manage: true }),
      null,
    ),
    "ines/planner is stopped. It reads this when you start it again. Start it…",
  );
  assert.equal(
    words("ines/planner", read({ state: "stopped" }), null),
    "ines/planner isn't running. It reads this when you start it.",
  );
  // Its session was ended, and their comment is what starts it (githost#1074).
  assert.equal(
    words(
      "ines/planner",
      read({ state: "stopped", manage: true, starts_again: true }),
      null,
    ),
    "ines/planner isn't running. Posting this starts it again, and it reads this then.",
  );
  assert.equal(
    words("ines/ledger-bot", read({ state: "exhausted", funder: "pat" }), null),
    "ines/ledger-bot is out of budget. It reads this once pat funds it.",
  );
  // An organization's agent, to one of its owners: they may do it themselves, so it isn't left to "harbor".
  const theirs = { login: "harbor/scout", owner: "harbor", funder: "harbor" };
  assert.equal(
    words(
      "harbor/scout",
      read({ ...theirs, state: "stopped", manage: true }),
      null,
    ),
    "harbor/scout isn't running. It reads this when you start it. Start it…",
  );
  assert.equal(
    words(
      "harbor/scout",
      read({ ...theirs, state: "exhausted", manage: true }),
      null,
    ),
    "harbor/scout is out of budget. It reads this once you fund it. Fund it…",
  );
  // Someone else's agent: it names who starts it.
  assert.equal(
    words(
      "pat/planner",
      read({ login: "pat/planner", owner: "pat", state: "stopped" }),
      null,
    ),
    "pat/planner isn't running. It reads this when pat starts it.",
  );
});

void test("elsewhere is working, its goal unnamed: a mention reaches it as it would here", () => {
  assert.equal(
    words("ines/builder-7", read({ state: "elsewhere" }), issue),
    "ines/builder-7 is working elsewhere. It reads this after the step it's on.",
  );
});

void test("a goal in the same repository is 'this issue' whether named bare or in full", () => {
  const g = {
    repo: "acceptance/orbit",
    number: 12,
    title: "Reverse geocoding GA",
  };
  assert.equal(
    goalIsHere(g, {
      kind: "issue",
      repo: "orbit",
      number: 12,
    }),
    true,
  );
});

void test("a wake says whose budget it spends", () => {
  assert.equal(
    nowWords({ state: "asleep", funder: "rhea" }, "ines"),
    "It wakes, on the budget rhea gave it, and reads this first.",
  );
  assert.equal(
    nowWords({ state: "asleep", funder: "ines" }, "ines"),
    "It wakes, and reads this first.",
  );
  assert.equal(
    nowWords({ state: "working", funder: "rhea" }, "ines"),
    "It reads this after the step it's on.",
  );
});

void test("past the rows, a count", () => {
  assert.equal(moreWords(1), "…and 1 more agent, who reads it too.");
});

void test("the mark: what its author did, the same words for a working or an asleep agent", () => {
  assert.equal(markWords([]), null);
  const m = markWords(["ines/builder-7", "ines/scout"])!;
  assert.equal(
    `${m.lead}${m.names.join(" and ")}${m.tail}`,
    " and asked ines/builder-7 and ines/scout to look now",
  );
});

void test("an untitled goal: its reference is the link", () => {
  assert.equal(
    words(
      "ines/builder-7",
      read({ goal: { repo: "acme/atlas", number: 6, title: null } }),
      pull,
    ),
    "ines/builder-7 is working on #6. It reads this after the step it's on.",
  );
});

void test("mentionIds: the mentions as the account ids repo's comment write takes, once each", () => {
  const found = new Map([
    ["Ines/Builder-7", 41],
    ["ines/scout", 42],
    ["ines", 7],
  ]);
  assert.deepEqual(
    mentionIds(
      ["ines/builder-7", "ines/scout", "ines", "nobody", "Ines/Scout"],
      found,
    ),
    [41, 42, 7],
  );
  assert.deepEqual(mentionIds([], new Map()), []);
});

void test("a name the caret is at the end of is still being typed, whatever follows it", () => {
  // A line comment's box starts with a suggested change and its newline: typing after the block.
  const block = "```suggestion\nconst x = 1;\n```\n";
  const typing = `${block}@ines/rea\n`;
  assert.deepEqual(mentions(typing, typing.length - 1), []);
  const done = `${block}@ines/reach-check-bot is this right?\n`;
  assert.deepEqual(mentions(done, done.length - 1), ["ines/reach-check-bot"]);
  // In the middle of a draft: the name at the caret waits; the caret elsewhere, it's finished.
  const middle = "thanks @ines/buil and more";
  assert.deepEqual(mentions(middle, "thanks @ines/buil".length), []);
  assert.deepEqual(mentions(middle, middle.length), ["ines/buil"]);
  // Last in the draft, once the caret has left it, it's finished too.
  assert.deepEqual(mentions("thanks @ines/builder-7", 0), ["ines/builder-7"]);
  // A mention inside a suggestion block is code, not a mention.
  assert.deepEqual(mentions("```\n@ines/bot\n```\n", 99), []);
});

void test("an assignment: read, on its way, or what it waits for, and nothing to someone outside", () => {
  const unread = { at: null, session: null };
  const line = (over: Partial<ReachRead>, since = 5_000) =>
    assignedPieces(
      "ines/scout",
      read({ login: "ines/scout", read: unread, ...over }),
      issue,
      "ines",
      since,
    )
      ?.map((p) => p.text)
      .join("") ?? null;
  // Read, with when; stopped since, that too.
  const at = "2026-12-21T18:40:00Z";
  const done = { at, session: "s-1" };
  assert.deepEqual(
    assignedPieces("ines/scout", read({ read: done }), issue, "ines", 5_000),
    [
      { text: " read this " },
      { text: "", at, href: "/agents/ines/scout/sessions/s-1" },
      { text: "." },
    ],
  );
  assert.equal(
    line({ read: done, state: "stopped", halted: true, manage: true }),
    " read this . It's stopped now. Start it…",
  );
  // On its way: asleep or not running, for a minute, and while its start is going on.
  const waking = " is waking. It reads this as it starts.";
  assert.equal(line({ state: "asleep" }), waking);
  assert.equal(line({ state: "stopped" }), waking);
  assert.equal(line({ starting: true }, 600_000), waking);
  // It never came: whoever assigned it couldn't start it.
  assert.equal(
    line({ state: "asleep" }, 600_000),
    " is resting. It reads this when it next wakes.",
  );
  assert.equal(
    line({ state: "stopped", manage: true }, 600_000),
    " isn't running. It reads this when it next starts. Start it…",
  );
  // It won't start by itself: said at once.
  assert.equal(
    line({ state: "stopped", halted: true, manage: true }),
    " is stopped. It reads this when you start it again. Start it…",
  );
  assert.equal(
    line({ state: "exhausted" }),
    " is out of budget. It reads this once you fund it.",
  );
  assert.match(
    line({
      starting: true,
      held: {
        person: "ines",
        on: "codespace",
        reason: "stopped",
        machine: { name: "studio-1", display_name: "studio" },
      },
    }) ?? "",
    /^ isn't running yet\. studio was put to sleep, so it waits for you there\. .* Open it…$/,
  );
  assert.equal(
    line({
      starting: true,
      held: {
        person: "maya",
        on: "computer",
        reason: "offline",
        machine: null,
      },
    }),
    " isn't running yet. Waiting for maya before it can start. It starts by itself then.",
  );
  // Running.
  assert.equal(line({}), " is working. It reads this after the step it's on.");
  assert.equal(
    line({ goal: { repo: "acme/orbit", number: 12, title: "T" } }),
    " is working on this issue.",
  );
  // Someone outside, and an agent that took it itself.
  assert.equal(
    assignedPieces(
      "ines/scout",
      { login: "ines/scout", state: "uncertain", owner: "ines" },
      issue,
      "maya",
      5_000,
    ),
    null,
  );
  assert.equal(line({ read: null }), null);
});

void test("an issue asks about the agents assigned it, until each says it's on it", () => {
  const user = (login: string, type: "Bot" | "User"): User => ({ login, type });
  const scout = user("ines/scout", "Bot");
  const ines = user("ines", "User");
  const assigned = (id: number, created_at: string, actor = ines) => ({
    id,
    actor,
    event: "assigned",
    created_at,
    commit_id: null,
    assignee: scout,
  });
  const events = [
    assigned(1, "2026-12-20T10:00:00Z"),
    assigned(2, "2026-12-21T10:00:00Z"),
  ];
  const at = Date.parse("2026-12-21T10:00:00Z");
  const ask = (said: { login: string; at: number }[], evs = events) =>
    assignedAgents({ assignees: [ines, scout], events: evs, said });
  assert.deepEqual(ask([]), [{ login: "ines/scout", event: { id: 2, at } }]);
  // What it said before this assignment isn't about it.
  assert.equal(ask([{ login: "ines/scout", at: at - 1 }]).length, 1);
  assert.deepEqual(ask([{ login: "ines/scout", at: at + 1 }]), []);
  // The page doesn't hold the assignment: it asks still.
  assert.deepEqual(ask([], []), [{ login: "ines/scout", event: undefined }]);
  // It took it itself.
  assert.deepEqual(ask([], [assigned(3, "2026-12-21T10:00:00Z", scout)]), []);
});

void test("a pull request: assigned or asked to review, each asked about by itself", () => {
  const scout = { login: "ines/scout", type: "Bot" } as User;
  const ines = { login: "ines", type: "User" } as User;
  const at = Date.parse("2026-12-21T10:00:00Z");
  const events = [
    {
      id: 4,
      actor: ines,
      event: "review_requested",
      created_at: "2026-12-21T10:00:00Z",
      commit_id: null,
      requested_reviewer: scout,
    },
  ];
  assert.deepEqual(
    assignedAgents({ assignees: [scout], review: true, events, said: [] }),
    [{ login: "ines/scout", event: { id: 4, at } }],
  );
  assert.deepEqual(assignedAgents({ assignees: [scout], events, said: [] }), [
    { login: "ines/scout", event: undefined },
  ]);
  const goal = { repo: "acme/atlas", number: 11, title: "T" };
  const say = (review: boolean) =>
    assignedPieces(
      "ines/scout",
      read({ goal, read: { at: null, session: null } }),
      pull,
      "ines",
      5_000,
      review,
    )
      ?.map((p) => p.text)
      .join("");
  assert.equal(say(false), " is working on this pull request.");
  assert.equal(
    say(true),
    " is working on T #11. It reads this after the step it's on.",
  );
});

void test("next: an agent that can't go on for now says what gets it going, and what it can do then", () => {
  const next = (over: Partial<ReachRead>, viewer = "ines") =>
    nextPieces("builder-7", read(over), "finish this draft", viewer)
      ?.map((p) => p.text)
      .join("") ?? null;
  assert.equal(
    next({ state: "exhausted", manage: true }),
    "builder-7 is out of budget. Once you fund it, builder-7 can finish this draft. Fund it…",
  );
  // Whoever may fund it is told they can, though another agent's budget made it; nobody else is.
  assert.equal(
    next({ state: "exhausted", funder: "ines/lead", manage: true }),
    "builder-7 is out of budget. Once you fund it, builder-7 can finish this draft. Fund it…",
  );
  assert.equal(
    next({ state: "exhausted" }, "bo"),
    "builder-7 is out of budget. Once ines funds it, builder-7 can finish this draft.",
  );
  assert.equal(
    next({ state: "stopped", halted: true, manage: true }),
    "builder-7 is stopped. Once you start it again, builder-7 can finish this draft. Start it…",
  );
  assert.equal(
    next(
      {
        state: "asleep",
        held: {
          person: "ines",
          on: "codespace",
          reason: "limit",
          machine: null,
        },
      },
      "bo",
    ),
    "builder-7 isn't running yet. Waiting for ines before it can start. It starts by itself then.",
  );
  const until = { limited_until: "2026-12-22T21:00:00Z" };
  assert.equal(
    next({ state: "asleep", ...until }),
    "builder-7 is waiting for its Claude usage limit, which resets . Then builder-7 can finish this draft.",
  );
  assert.equal(
    words("builder-7", read({ state: "asleep", ...until }), pull),
    "builder-7 is waiting for its Claude usage limit, which resets . It reads this then.",
  );
  // Its person's words have it try sooner (githost#1049).
  assert.equal(
    words("builder-7", read({ state: "asleep", manage: true, ...until }), pull),
    "builder-7 is waiting for its Claude usage limit. It reads this , or right away if its usage is already back.",
  );
  // It can go on, or this reader isn't told: the page's own sentence stands.
  for (const state of ["working", "elsewhere", "asleep", "away"] as const)
    assert.equal(next({ state }), null);
  // With no session, a review wakes nothing: it's for whoever may start it, until it's on its way.
  assert.equal(
    next({ state: "stopped", manage: true }),
    "builder-7 isn't running. Once you start it, builder-7 can finish this draft. Start it…",
  );
  assert.equal(
    next({ state: "stopped" }, "bo"),
    "builder-7 isn't running. Once ines starts it, builder-7 can finish this draft.",
  );
  assert.equal(next({ state: "stopped", starting: true }), null);
  assert.equal(
    nextPieces(
      "builder-7",
      { login: "ines/builder-7", state: "uncertain", owner: "ines" },
      "finish this draft",
      "bo",
    ),
    null,
  );
});

const HEARS: Hears = {
  now: ["ines/Builder-7"],
  asked: [],
  assigned: [],
  tookPart: true,
  writes: true,
};
const END = Number.MAX_SAFE_INTEGER;

void test("a comment that names nobody is read by those the repository says, and by nobody else once it names somebody", () => {
  assert.deepEqual(readersOf("How do I open it?", END, HEARS), [
    "ines/builder-7",
  ]);
  assert.deepEqual(readersOf("How do I open it?", END, undefined), []);
  assert.deepEqual(readersOf("  \n", END, HEARS), []);
  assert.deepEqual(readersOf("@sam, see this", END, HEARS), ["sam"]);
  // The name at the caret isn't finished, and is somebody already.
  assert.deepEqual(readersOf("Ask @sam", 8, HEARS), []);
  const two = { ...HEARS, now: ["ines/a", "ines/b"], asked: ["ines/b"] };
  assert.deepEqual(readersOf("3 seats, not 4.", END, two), [
    "ines/b",
    "ines/a",
  ]);
  // Whoever waits for their answer has it, whomever it names.
  assert.deepEqual(readersOf("Yes. @sam, fyi", END, two), ["sam", "ines/b"]);
});

void test("the box says which agents have this and don't read it now", () => {
  const says = (
    draft: string,
    over: Partial<Hears>,
    read: string[] = [],
    kind: "issue" | "pull" = "issue",
    caret = END,
  ): string | undefined => {
    const here = {
      kind,
      repo: "ines/tides",
      hears: { ...HEARS, now: [], ...over },
    };
    return unheardPieces(
      draft,
      here,
      waitersOf(draft, caret, here, read),
      read.length,
    )
      ?.map((p) => p.text)
      .join("");
  };
  const theirs = { assigned: ["ines/lead"] };
  const waits =
    "ines/lead is assigned to this issue, and reads this when it next works. To have it look now, write @ines/lead.";
  assert.equal(says("It's broken on my phone", theirs), waits);
  // Somebody whose @name has no agent look isn't told to write one.
  assert.equal(
    says("It's broken", { ...theirs, writes: false }, [], "pull"),
    "ines/lead is assigned to this pull request, and reads this when it next works.",
  );
  assert.equal(
    says("Hm", { assigned: ["ines/a", "ines/b"] }),
    "ines/a and ines/b are assigned to this issue, and read this when they next work. To have one look now, type @ and choose it.",
  );
  assert.equal(
    says("Hm", { assigned: ["ines/a", "ines/b", "ines/c"], writes: false }),
    "ines/a and 2 more agents are assigned to this issue, and read this when they next work.",
  );
  // One that a plain comment wakes waits once the comment is for somebody else, and not while a name is being typed.
  const mine = { ...theirs, now: ["ines/lead"] };
  assert.equal(says("3 seats, not 4.", mine, ["ines/lead"]), undefined);
  assert.equal(says("3 seats. @kim", mine, [], "issue", 13), undefined);
  assert.equal(says("3 seats. @kim, fyi", mine), waits);
  assert.equal(says("@lead, 3 seats", mine, ["ines/lead"]), undefined);
  // Named, it isn't told to be named, though how it stands couldn't be read.
  assert.equal(says("@lead, 3 seats", mine), undefined);
  assert.equal(says("@Ines/Lead, 3 seats", mine), undefined);
  assert.equal(
    says("Yes. @kim, fyi", { ...mine, asked: ["ines/lead"] }),
    undefined,
  );
  assert.equal(says("  ", theirs), undefined);
});

void test("one that couldn't look now, named or not, says how it stands instead", () => {
  for (const over of [
    { state: "exhausted" },
    { state: "away" },
    { state: "stopped", halted: true },
    { state: "stopped" },
    { state: "asleep", offline: { computer: null } },
  ] satisfies Partial<ReachRead>[])
    assert.equal(cantLook(read(over)), true, JSON.stringify(over));
  // Its name wakes these, or starts them.
  for (const over of [
    { state: "working" },
    { state: "asleep" },
    { state: "stopped", starts_again: true },
    { state: "stopped", starting: true },
  ] satisfies Partial<ReachRead>[])
    assert.equal(cantLook(read(over)), false, JSON.stringify(over));
  assert.equal(
    cantLook({ login: "ines/lead", state: "uncertain", owner: "ines" }),
    false,
  );
});

void test("and that no agent reads it now, where one took part and none has it", () => {
  const says = (over: Partial<Hears>, draft = "Thanks"): string | undefined =>
    unheardPieces(
      draft,
      { kind: "issue", hears: { ...HEARS, now: [], ...over } },
      [],
      0,
    )
      ?.map((p) => p.text)
      .join("");
  assert.equal(
    says({}),
    "No agent reads this now. To have one look now, type @ and choose it.",
  );
  assert.equal(says({ writes: false }), "No agent reads this now.");
  assert.equal(says({ tookPart: false }), undefined);
  assert.equal(says({}, "@kim, thanks"), undefined);
  assert.equal(says({ now: ["ines/lead"] }), undefined);
});

void test("the page turns the repository's answer into logins, and keeps who has it", () => {
  const user = (login: string, type: User["type"]): User => ({ login, type });
  const lead = user("ines/lead", "Bot");
  const opener = user("ines/scout", "Bot");
  const who = new Map([
    [1, lead],
    [2, opener],
    [3, user("ines/other", "Bot")],
  ]);
  const here = (hears: Parameters<typeof hearsHere>[0]): Hears | undefined =>
    hearsHere(
      hears,
      (id) => who.get(id) ?? user("ghost", "User"),
      { assignees: [lead, user("ines", "User")] },
      [opener],
      true,
    );
  assert.equal(here(undefined), undefined);
  // The one that opened it reads a plain comment too, and doesn't have it.
  assert.deepEqual(here({ now: [1, 2], waits: [3], asked: [] }), {
    now: ["ines/lead", "ines/scout"],
    asked: [],
    assigned: ["ines/lead", "ines/other"],
    tookPart: true,
    writes: true,
  });
  // One that's retired never reads it: nothing is said of it.
  who.set(3, {
    ...user("ines/other", "Bot"),
    waits: { why: "retired", words: "It's retired." },
  });
  assert.deepEqual(here({ now: [1], waits: [3], asked: [] })?.assigned, [
    "ines/lead",
  ]);
});

void test("a posted comment asked only whom it names: one that names nobody asked nobody", () => {
  const reach = [{ agent: "ines/builder-7", act: "now" as const }];
  assert.deepEqual(askedByName({ body: "Thanks, that's it.", reach }), []);
  assert.deepEqual(askedByName({ body: "Look again, @builder-7", reach }), [
    "ines/builder-7",
  ]);
  assert.deepEqual(askedByName({ body: "Look again, @builder-7" }), []);
  assert.deepEqual(askedByName({ body: null, reach }), []);
});

void test("where a comment names nobody, the agent that reads it soonest comes first", () => {
  const rows = [
    ["a/stopped", read({ state: "stopped" })],
    [
      "a/limit",
      read({ state: "asleep", limited_until: "2026-12-26T21:00:00Z" }),
    ],
    ["a/resting", read({ state: "asleep" })],
    ["a/asks", read({ state: "working", asks: true })],
    ["a/works", read({ state: "working" })],
    ["a/starts", read({ state: "stopped", starts_again: true })],
  ] as const;
  assert.deepEqual(
    soonestFirst(rows).map(([login]) => login),
    ["a/works", "a/resting", "a/starts", "a/stopped", "a/limit", "a/asks"],
  );
});

void test("a new issue is for those ticked, then those it names, once each", () => {
  const draft = "@builder-7 and @acme/scout, with @ines. @acme/half";
  assert.deepEqual(
    openedFor(["Acme/Builder-7"], draft, draft.length, "acme/orbit"),
    [
      { login: "Acme/Builder-7", assigned: true },
      { login: "acme/scout", assigned: false },
      { login: "ines", assigned: false },
    ],
  );
  assert.deepEqual(openedFor([], "", 0, "acme/orbit"), []);
});

void test("a new issue says what opening it does for each agent, before it's opened", () => {
  const says = (
    r: Partial<ReachRead> | null,
    assigned = true,
    writes = true,
  ): string =>
    openingPieces(
      "ines/builder-7",
      r === null ? null : read(r),
      assigned,
      { repo: "acme/orbit", writes },
      "ines",
    )
      .map((p) => p.text)
      .join("");
  const starts = " starts on this when you open the issue.";
  assert.equal(
    says({ state: "stopped", manage: true, can_start: true }),
    starts,
  );
  // An owner of its organization starts it, though they aren't above it.
  assert.equal(
    says({ state: "stopped", owner: "acme", can_start: true }),
    starts,
  );
  // Somebody above it who left the organization doesn't.
  assert.doesNotMatch(
    says({ state: "stopped", owner: "acme", manage: true }),
    /starts on this|Start it/,
  );
  assert.equal(
    says({
      state: "stopped",
      manage: true,
      can_start: true,
      starts_again: true,
    }),
    starts,
  );
  // Assigned by somebody who couldn't start it, it isn't started.
  assert.match(
    says({ state: "stopped", owner: "maya" }),
    /isn't running\. It reads this when maya starts it\./,
  );
  // Stopped by somebody, an assignment doesn't lift that.
  assert.match(
    says({ state: "stopped", halted: true, manage: true }),
    /is stopped\. It reads this when you start it again\./,
  );
  assert.match(says({ state: "exhausted", manage: true }), /out of budget/);
  assert.match(says({ state: "asleep" }), /is resting\. It wakes/);
  assert.match(says({ state: "working" }), /after the step it's on/);
  // Named alone, one that never ran isn't started; one that did, by whoever it answers to, is.
  assert.match(
    says({ state: "stopped", manage: true }, false),
    /isn't running\. It reads this when you start it\./,
  );
  assert.match(
    says({ state: "stopped", manage: true, starts_again: true }, false),
    /Opening the issue starts it again/,
  );
  // Nobody below write starts or wakes one, whatever its state, which isn't said.
  for (const state of ["working", "asleep", "stopped", "exhausted"] as const)
    assert.equal(
      says({ state, manage: true }, true, false),
      " reads this when it next works. Opening the issue doesn't start it.",
    );
  // Its state unread, it's assigned all the same, and nothing says that it won't start.
  assert.match(says(null), /assigned this, and may start/);
});
