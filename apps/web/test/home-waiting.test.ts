// Home's Waiting for you (lib/home/waiting.ts, githost/githost#388): one list of what stands still until the reader does
// something, whoever waits, those who have stopped for it first; and what they've answered already isn't in it.
import type { Mend } from "../src/lib/home/led.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { goalSaidDone } from "@githost/lib/inbound";
import type { Needs } from "@githost/rest/home";
import { askInMessage, type AskedThere } from "../src/lib/account/ask-words.ts";
import { afterClose, CALLED_OFF } from "../src/lib/account/closed-question.ts";
import { LATE_LINE } from "../src/lib/account/spoke-words.ts";
import type { ReadyLine } from "../src/lib/home/ready.ts";
import {
  endOf,
  placesAsked,
  stillWaiting,
  withoutCalledOff,
  briefOf,
  WAITING_SHOWN,
  wholeRows,
  waitingOf,
  type WaitingFrom,
} from "../src/lib/home/waiting.ts";

type Agent = Needs["agents"][number];
type Led = WaitingFrom["led"][number];
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-10T00:00:00Z");
const at = (hours: number): string => new Date(T0 + hours * HOUR).toISOString();
const bot = (login: string, id = 7): NonNullable<Agent["lead"]> => ({
  login,
  id,
  type: "Bot",
  html_url: null,
});
const asks = (login: string, over: Partial<Agent> = {}): Agent => ({
  agent: bot(login),
  need: "asks",
  why: "mention",
  since: at(0),
  until: null,
  lead: null,
  working: false,
  started_by: bot("mara/tide-lead"),
  asked_on: { repository_id: 5, type: "Issue", number: 1 },
  message_id: null,
  other_questions_count: 0,
  window: null,
  ...over,
});
const needs = (...agents: Agent[]): Needs => ({
  as_of: at(24),
  stuck_count: 0,
  asks_count: agents.length,
  idle_count: 0,
  waits_count: 0,
  unheard_count: 0,
  more: false,
  groups: [],
  agents,
  changes: { to_merge: [], still: [], still_more_count: 0 },
});
const led = (login: string, over: Partial<Led> = {}): Led => ({
  login,
  agentId: 9,
  said: null,
  opened: null,
  unasked: null,
  pushed: null,
  left: null,
  saidAt: 0,
  goal: null,
  asksYou: T0,
  saysDone: null,
  asleep: false,
  unstarted: false,
  noWay: false,
  ask: {
    id: 1,
    since: T0,
    on: "mention",
    repoId: 5,
    thing: "issue/1",
    machine: null,
  },
  wroteBack: null,
  heardYou: null,
  inTurn: false,
  offline: null,
  onGithost: false,
  working: false,
  stopped: null,
  rests: null,
  since: [],
  team: null,
  ...over,
});
const line = (
  kind: ReadyLine["kind"],
  over: Partial<ReadyLine>,
): ReadyLine => ({
  kind,
  words: `${kind} words`,
  act: "Open",
  title: "Feet or meters",
  who: null,
  since: T0,
  quote: null,
  step: null,
  repo: "mara/tides",
  repoId: 5,
  href: "/mara/tides/issues/1",
  ...over,
});
const there = (over: Partial<AskedThere> = {}): AskedThere => ({
  repoId: 5,
  type: "Issue",
  number: 1,
  mentions: [
    {
      by: 7,
      passages: ["@mara feet or meters?"],
      wrote: { what: "comment", id: 31 },
    },
  ],
  over: null,
  ...over,
});
const from = (over: Partial<WaitingFrom> = {}): WaitingFrom => ({
  led: [],
  needs: null,
  ready: [],
  asked: [],
  messages: new Map(),
  answered: new Map(),
  askedFor: new Map(),
  names: new Map([[5, "mara/tides"]]),
  links: new Map(),
  origin: "https://githost.test",
  self: 1,
  reader: "mara",
  ...over,
});
const keys = (f: Partial<WaitingFrom>) => waitingOf(from(f)).map((r) => r.key);

void test("a line that nobody waits on can be put away, and says no more than its title (githost#1173)", () => {
  const title = "mara/kelp had its last turn refused by Claude";
  const rows = waitingOf(
    from({
      ready: [
        line("ask", { title, thread: "12", repo: null, words: "for you" }),
        line("review", { href: "/mara/tides/pull/2" }),
      ],
    }),
  );
  assert.deepEqual(
    rows.map((r) => [r.words, r.away, briefOf(r).says]),
    [
      ["", "12", ""],
      ["review words", undefined, "review words"],
    ],
  );
});

void test("those stopped until the reader answers come first, then what was asked, then a computer that may come back, then who works on", () => {
  assert.deepEqual(
    keys({
      led: [
        led("mara/lead", { asksYou: T0 + 3 * HOUR }),
        led("mara/reef", {
          asksYou: null,
          ask: {
            id: 3,
            since: T0,
            on: "computer",
            repoId: null,
            thing: "offline",
            machine: { name: "r1", displayName: "Harbor laptop" },
          },
        }),
      ],
      needs: needs(
        asks("mara/going", { since: at(-9), working: true }),
        asks("mara/ebb", { since: at(1) }),
        asks("mara/reef", { since: at(-8), why: "computer", asked_on: null }),
      ),
      ready: [
        line("review", { who: "nora", href: "/r", since: T0 + 2 * HOUR }),
        line("invitation", { href: "/i", since: null }),
        line("mention", { who: "nora", href: "/q", since: T0 + 4 * HOUR }),
      ],
    }),
    [
      "mara/ebb",
      "mara/lead",
      "mention /q",
      "review /r",
      "invitation /i",
      "mara/reef",
      "mara/going",
    ],
  );
});

void test("one that stopped with its goal open waits among those that say they're done, with the last it said since it was asked (githost#1199)", () => {
  const idle = (login: string, id: number, over: Partial<Agent> = {}): Agent =>
    asks(login, {
      agent: bot(login, id),
      need: "idle",
      why: null,
      asked_on: null,
      started_by: null,
      ...over,
    });
  const goal = (over: object = {}): Led["goal"] => ({
    sentence: "Fix the broken links",
    state: "open",
    shows: [],
    doneBy: null,
    byYou: true,
    setAt: T0 - HOUR,
    ...over,
  });
  const said = (hours: number, text: string): Led["said"] => ({
    text,
    at: T0 + hours * HOUR,
    issue: null,
  });
  const agents = [
    idle("mara/links", 11, { since: at(1) }),
    idle("mara/boats", 12, {
      since: at(2),
      window: { yours: true, owner: "mara", computer: "reef-laptop" },
    }),
    // They've pressed Done, and its account is yet to hear.
    idle("mara/hours", 13),
  ];
  const rows = waitingOf(
    from({
      led: [
        led("mara/links", {
          agentId: 11,
          asksYou: null,
          ask: null,
          goal: goal(),
          said: said(0, "All **twelve** are fixed."),
        }),
        led("mara/boats", {
          agentId: 12,
          asksYou: null,
          ask: null,
          goal: goal({ sentence: "Late boats", byYou: undefined }),
          said: said(-2, "The queue is empty."),
        }),
        led("mara/hours", {
          agentId: 13,
          asksYou: null,
          ask: null,
          goal: goal({ state: "done" }),
        }),
      ],
      needs: {
        ...needs(asks("mara/ebb", { since: at(3) }), ...agents),
        groups: [
          {
            need: "idle",
            why: null,
            agents_count: 3,
            since: at(0),
            until: null,
            yours: false,
            about: null,
            lead: null,
            machine: null,
            owner: "mara",
          },
        ],
      },
    }),
  );
  assert.deepEqual(
    rows.map((r) => [r.key, r.words, r.stopped?.said, r.act?.href]),
    [
      [
        "mara/links",
        "You asked: “Fix the broken links” It stopped with that still open, and waits for your Done or Not yet.",
        "All **twelve** are fixed.",
        "/agents/mara/links#goal",
      ],
      ["mara/ebb", "Asked you on", undefined, "/mara/tides/issues/1"],
      [
        "mara/boats",
        "It was asked: “Late boats” It stopped with that still open, and waits for your Done or Not yet.",
        null,
        "/agents/mara/boats#goal",
      ],
    ],
  );
  assert.match(rows[2]?.stopped?.hint ?? "", /on reef-laptop\. Open it there/);
  assert.equal(briefOf(rows[0]!).says, "stopped, and waits for you to check");
  // With only a token, what it asks is known from the reader's Inbox alone, and comes first.
  const [asked] = waitingOf(
    from({
      needs: {
        ...needs(idle("mara/links", 11)),
        groups: [],
      },
      ready: [line("mention", { who: "mara/links", href: "/q" })],
    }),
  );
  assert.deepEqual([asked?.key, asked?.stopped], ["mara/links", undefined]);
});

void test("a question is quoted in its asker's words, and its links open at the comment it's in", () => {
  const [row] = waitingOf(
    from({ needs: needs(asks("mara/ebb")), asked: [there()] }),
  );
  const href = "/mara/tides/issues/1#issuecomment-31";
  assert.deepEqual(
    [row?.quote, row?.words, row?.on, row?.act, row?.closes, row?.startedBy],
    [
      "Feet or meters?",
      "On",
      { title: "mara/tides#1", href },
      // Whoever presses that comes to answer, and the page's box is for it (githost#1089).
      {
        label: "Answer there",
        href: "/mara/tides/issues/1?answer=31#issuecomment-31",
      },
      "/mara/tides/issues/1",
      "mara/tide-lead",
    ],
  );
  // The Inbox's own line has the issue's title.
  assert.equal(
    waitingOf(
      from({
        needs: needs(asks("mara/ebb")),
        ready: [line("mention", { who: "mara/ebb", href })],
      }),
    )[0]?.on?.title,
    "Feet or meters",
  );
});

void test("what the reader has answered or put away isn't waiting, until it's asked again", () => {
  const f = (over: AskedThere["over"]) =>
    keys({ needs: needs(asks("mara/ebb")), asked: [there({ over })] });
  assert.deepEqual(f({ at: T0 + 1, answered: true }), []);
  assert.deepEqual(f({ at: T0 + 1, answered: false }), []);
  // An answer from before it asked is to an earlier question.
  assert.deepEqual(f({ at: T0 - 1, answered: true }), ["mara/ebb"]);
});

void test("an agent has one row, from the read that knows it best, and people's questions each have theirs", () => {
  const f = {
    led: [led("mara/lead")],
    needs: needs(asks("mara/lead"), asks("mara/ebb")),
    ready: [
      line("mention", { who: "mara/lead" }),
      line("mention", { who: "mara/token-only", href: "/a" }),
      line("mention", { who: "nora", href: "/b" }),
      line("mention", { who: "nora", href: "/c" }),
    ],
  };
  assert.deepEqual(keys(f).toSorted(), [
    "mara/ebb",
    "mara/lead",
    "mara/token-only",
    "mention /b",
    "mention /c",
  ]);
});

void test("what isn't the reader's to answer has no row", () => {
  assert.deepEqual(
    keys({
      led: [led("mara/quiet", { asksYou: null, ask: null })],
      needs: needs(
        asks("mara/c", { lead: bot("mara/tide-lead") }),
        asks("mara/d", { need: "stuck", why: "budget", working: null }),
      ),
    }),
    [],
  );
});

void test("what it asked by anything but a comment is answered on its page", () => {
  const act = (why: string | null) =>
    waitingOf(from({ needs: needs(asks("mara/ebb", { why })) }))[0]?.act?.href;
  assert.equal(act("goal"), "/agents/mara/ebb/answer");
  assert.equal(act("message"), "/agents/mara/ebb#write-text");
  // Which question, so that its page's box answers the one Home quotes and no other (githost#955).
  const [one] = waitingOf(
    from({
      needs: needs(asks("mara/ebb", { why: "message", message_id: "m-1" })),
      messages: new Map([["m-1", "Meters or feet?"]]),
    }),
  );
  assert.equal(one?.act?.href, "/agents/mara/ebb?answer=m-1#write");
  // One in a repository the reader can't read is never named.
  const [hidden] = waitingOf(
    from({ needs: needs(asks("mara/ebb")), names: new Map() }),
  );
  assert.deepEqual(
    [hidden?.on, hidden?.act?.label],
    [null, "See what it asked"],
  );
});

void test("Home asks its reader's Inbox only of what was asked in a comment", () => {
  assert.deepEqual(
    placesAsked(
      needs(asks("mara/a"), asks("mara/b", { why: "goal", asked_on: null })),
    ),
    [{ repoId: 5, type: "Issue", number: 1 }],
  );
});

void test("what it asked in a message is quoted, and the goal it says is done is named, from the reader's Inbox", () => {
  const row = (why: string, text: string) =>
    waitingOf(
      from({
        needs: needs(asks("mara/ebb", { why, message_id: "m1" })),
        messages: new Map([["m1", text]]),
      }),
    )[0];
  const asked = row("message", "The pool is empty. Shall I fund it?");
  assert.deepEqual(
    [asked?.quote, asked?.words, asked?.act?.label, asked?.closes],
    [
      "The pool is empty. Shall I fund it?",
      "In a message to you.",
      "Answer",
      "message/m1",
    ],
  );
  const done = row(
    "goal",
    goalSaidDone("mara/ebb", "The tables are right") +
      "\n\nIt didn't say how to check it. Its goal, on its page, says what it did after you asked.",
  );
  assert.deepEqual(
    [done?.quote, done?.words],
    [
      null,
      "It says its goal is done: “The tables are right”, and waits for your Done or Not yet.",
    ],
  );
});

void test("a question answered in a message leaves Home before the agent has read the answer, and its goal still waits", () => {
  const shown = (why: string, answered: readonly string[]) =>
    keys({
      needs: needs(asks("mara/ebb", { why, message_id: "m1", asked_on: null })),
      messages: new Map([["m1", "Shall I fund it?"]]),
      answered: new Map(answered.map((id) => [id, T0 + HOUR])),
    });
  assert.equal(shown("message", []).length, 1);
  assert.equal(shown("message", ["another"]).length, 1);
  assert.deepEqual(shown("message", ["m1"]), []);
  assert.equal(shown("goal", ["m1"]).length, 1);
  // Its row hears first that its goal was answered: what the reader is told of it still says so a moment longer (githost#1098).
  const goal = asks("mara/ebb", {
    why: "goal",
    message_id: null,
    asked_on: null,
  });
  const listed = (state: "open" | "says_done") =>
    keys({
      needs: needs(goal),
      led: [
        led("mara/ebb", {
          asksYou: null,
          ask: null,
          goal: {
            setAt: 1,
            sentence: "Mend it",
            state,
            shows: [],
            doneBy: null,
          },
        }),
      ],
    });
  assert.equal(listed("says_done").length, 1);
  assert.deepEqual(listed("open"), []);
});

void test("an agent that asked more than one thing has one row, which says how many more wait", () => {
  const row = (more: number, led_ = false) =>
    waitingOf(
      from({
        led: led_ ? [led("mara/ebb", { asksYou: T0, ask: null })] : [],
        needs: needs(
          asks("mara/ebb", {
            why: "message",
            message_id: "m1",
            asked_on: null,
            other_questions_count: more,
          }),
        ),
        messages: new Map([["m1", "Feet or meters?"]]),
      }),
    ).map((r) => [r.key, r.others]);
  assert.deepEqual(row(1), [["mara/ebb", 1]]);
  assert.deepEqual(row(0), [["mara/ebb", 0]]);
  assert.deepEqual(row(2, true), [["mara/ebb", 2]]);
});

void test("a long message is quoted from where it asks", () => {
  const long = "What happened so far. ".repeat(20).trim();
  assert.equal(askInMessage(`${long}\n\nMay I go on?`), "May I go on?");
  assert.equal(
    askInMessage(`${long}\n\nMay I go on? It costs $20.\n\nThank you.`),
    "May I go on? It costs $20.",
  );
  // Without a question mark too (githost#1160); where nothing asks, from its start.
  assert.equal(askInMessage(`${long}\n\nTell me which.`), "Tell me which.");
  assert.equal(askInMessage(`${long}\n\nThank you.`), long);
});

void test("an agent held on its organization's computer says which one and what it waits for", () => {
  const login = "harbor/reef-build";
  const held = {
    id: 3,
    since: T0,
    on: "computer",
    repoId: null,
    thing: "offline",
    machine: { name: "r1", displayName: "Harbor laptop" },
  };
  const need = asks(login, { why: "computer", asked_on: null });
  const [row] = waitingOf(
    from({
      led: [led(login, { asksYou: null, ask: held })],
      needs: needs(need),
    }),
  );
  assert.match(row?.words ?? "", /^Waiting for Harbor laptop to come back\./);
  assert.deepEqual(row?.act, {
    label: "Open its page",
    href: "/agents/harbor/reef-build",
  });
  // With no word of which, it says where that's said, and doesn't call the computer the reader's.
  const [plain] = waitingOf(from({ needs: needs(need) }));
  assert.equal(
    plain?.words,
    "It hasn't started: the computer it's to run on isn't ready for it. Its page says what to do.",
  );
});

void test("a step an agent asks to be allowed is under what stops others while it goes on, and among them once it has stopped", () => {
  const step = (waits: boolean, what = "make deploy") =>
    line("permission", {
      who: "mara/scout",
      since: T0 - 1000,
      repo: null,
      repoId: null,
      href: "/agents/mara/scout#question",
      act: "Answer",
      step: { wants: "run a command", what, why: "", waits, held: false },
    });
  const question = line("mention", { who: "mara/ebb" });
  const [first, going] = waitingOf(from({ ready: [step(false), question] }));
  assert.equal(first?.who, "mara/ebb");
  assert.equal(going?.step, "make deploy");
  assert.equal(
    going.words,
    "Asks to run a command, and goes on with other work meanwhile.",
  );
  assert.equal(going.going, true);
  assert.equal(going.on, null);
  assert.deepEqual(going.act, {
    label: "Answer",
    href: "/agents/mara/scout#question",
  });
  // Stopped for it: with the others, the longest waiting first.
  const [stopped] = waitingOf(from({ ready: [question, step(true)] }));
  assert.equal(stopped?.who, "mara/scout");
  assert.equal(
    stopped.words,
    "Asks to run a command, and has done what it could without it.",
  );
  // One row an agent. A command of many lines shows its first, a long one its start, and either says so.
  const both = waitingOf(
    from({ ready: [line("mention", { who: "mara/scout" }), step(false)] }),
  );
  assert.equal(both.length, 1);
  assert.equal(
    waitingOf(from({ ready: [step(false, "make deploy")] }))[0]?.words,
    "Asks to run a command, and goes on with other work meanwhile.",
  );
  const [lines] = waitingOf(
    from({ ready: [step(true, "publish.sh hours.html\nrm -r photos")] }),
  );
  assert.equal(lines?.step, "publish.sh hours.html");
  assert.match(
    lines.rest ?? "",
    /This is only the start of the command\. scout's page has the rest\.$/,
  );
  assert.match(
    waitingOf(from({ ready: [step(false, "a\u202eb")] }))[0]?.step ?? "",
    /^a.*202E.*b$/i,
  );
  assert.match(
    waitingOf(from({ ready: [step(false, "x".repeat(500))] }))[0]?.step ?? "",
    /^x{160}…$/,
  );
});

void test("a computer's question is the computer's, though it says which agent was used there (githost#916)", () => {
  const [row] = waitingOf(
    from({ ready: [line("transcripts", { who: "mara/scout", since: 5 })] }),
  );
  // scout is named in the words, and has no row of its own for it: it isn't what waits.
  assert.equal(row?.who, null);
  assert.equal(row.computer, "one");
  const [many] = waitingOf(
    from({ ready: [line("transcripts", { several: true, since: 5 })] }),
  );
  assert.equal(many?.computer, "several");
  assert.equal(row.since, 5);
});

void test("a computer's question comes after every agent's, one that works on too, and always has a row (githost#157)", () => {
  const ready = [line("transcripts", { href: "/c", since: T0 - 90 * HOUR })];
  const asking = (n: number) =>
    needs(
      ...Array.from({ length: n }, (_, i) =>
        asks(`mara/a${String(i)}`, { since: at(i), working: true }),
      ),
    );
  assert.deepEqual(keys({ ready, needs: asking(2) }), [
    "mara/a0",
    "mara/a1",
    "transcripts /c",
  ]);
  const many = keys({ ready, needs: asking(8) });
  assert.equal(many.length, 9);
  assert.equal(many.indexOf("transcripts /c"), WAITING_SHOWN - 1);
});

void test("past six, all but the first three are a line each, by what they were asked for (githost#1124)", () => {
  assert.deepEqual([1, 6, 7, 20].map(wholeRows), [1, 6, 3, 3]);
  const waiting = needs(
    asks("mara/hall", {
      agent: { ...bot("mara/hall"), id: 91 },
      why: "goal",
      asked_on: null,
    }),
    asks("mara/buoys", {
      agent: { ...bot("mara/buoys"), id: 92 },
      why: "session",
      asked_on: null,
    }),
    asks("mara/unknown", { why: "session", asked_on: null }),
  );
  const brief = Object.fromEntries(
    waitingOf(
      from({
        needs: waiting,
        askedFor: new Map([
          [91, { sentence: "Make the hall's page shorter" }],
          [92, { sentence: "Choose the buoys' color" }],
        ]),
        ready: [
          line("review", {
            who: "nora",
            title: "Tomorrow's tides",
            href: "/mara/tides/pull/2",
          }),
        ],
      }),
    ).map((r) => [r.who ?? "", briefOf(r)] as const),
  );
  assert.equal(brief["mara/hall"]?.title, "Make the hall's page shorter");
  assert.equal(
    brief["mara/hall"].says,
    "says it's done, and waits for you to check",
  );
  assert.equal(brief["mara/buoys"]?.title, "Choose the buoys' color");
  assert.equal(
    brief["mara/buoys"].says,
    "has a question open for you in its session",
  );
  // Where nobody knows what it was asked for, its name is what there is.
  assert.equal(brief["mara/unknown"]?.title, "mara/unknown");
  assert.deepEqual(brief["nora"], {
    title: "Tomorrow's tides",
    href: "/mara/tides/pull/2",
    says: "asks for your review",
  });
});

void test("a question comes before work that's said to be done, however long that has waited (githost#1124)", () => {
  assert.deepEqual(
    keys({
      needs: needs(
        asks("mara/hall", { why: "goal", asked_on: null, since: at(0) }),
        asks("mara/buoys", { why: "session", asked_on: null, since: at(5) }),
      ),
    }),
    ["mara/buoys", "mara/hall"],
  );
});

void test("what the reader asked for themselves comes first of those that stand alike, and its row says so (githost#1130)", () => {
  const mine = { ...bot("harbor/parking"), id: 93 };
  const rows = waitingOf(
    from({
      needs: needs(
        asks("mara/buoys", { why: "session", asked_on: null, since: at(0) }),
        asks("harbor/parking", {
          agent: mine,
          why: "goal",
          asked_on: null,
          since: at(5),
        }),
      ),
      askedFor: new Map([
        [93, { sentence: "Our number on the parking page", byYou: true }],
      ]),
    }),
  );
  assert.deepEqual(
    rows.map((r) => [r.who, r.byYou]),
    [
      ["harbor/parking", true],
      ["mara/buoys", undefined],
    ],
  );
  assert.match(
    rows[0]?.words ?? "",
    /^It says it's done with what you asked for: “Our number on the parking page”/,
  );
});

void test("a question its session fell asleep on is quoted, and answered where it stands (githost#1004)", () => {
  const session = needs(
    asks("mara/scout", { why: "session", asked_on: null, since: at(0) }),
  );
  const [row, ...more] = waitingOf(
    from({
      needs: session,
      ready: [
        line("permission", {
          who: "mara/scout",
          since: T0 + HOUR,
          repo: null,
          repoId: null,
          href: "/agents/mara/scout#question",
          act: "Answer",
          step: {
            wants: "ask you something",
            what: "Feet or meters?",
            why: "",
            waits: true,
            held: false,
          },
        }),
      ],
    }),
  );
  assert.deepEqual(more, []);
  assert.equal(row?.quote, "Feet or meters?");
  assert.equal(row.words, LATE_LINE);
  assert.equal(row.act?.href, "/agents/mara/scout#question");
  assert.equal(row.since, T0);
});

void test("a step its session fell asleep on shows its command, and one it went on without leaves the session's own line (githost#1004)", () => {
  const session = needs(
    asks("mara/scout", { why: "session", asked_on: null, since: at(0) }),
  );
  const of = (waits: boolean) =>
    waitingOf(
      from({
        needs: session,
        ready: [
          line("permission", {
            who: "mara/scout",
            since: T0 + HOUR,
            repo: null,
            repoId: null,
            href: "/agents/mara/scout#question",
            act: "Answer",
            step: {
              wants: "run a command",
              what: "git rm -r charts/2024",
              why: "",
              waits,
              held: false,
            },
          }),
        ],
      }),
    );
  const [late, ...more] = of(true);
  assert.deepEqual(more, []);
  assert.equal(late?.step, "git rm -r charts/2024");
  assert.equal(
    late.words,
    "Asks to run a command, and stopped waiting before you answered. Your answer wakes it.",
  );
  assert.equal(late.act?.href, "/agents/mara/scout#question");
  assert.equal(late.since, T0);
  assert.equal(of(false)[0]?.step, undefined);
});

void test("a question Claude Code stands still for is said in its own words, in place of the line that one is open (githost#841)", () => {
  const held = (wants: string, what: string) =>
    line("permission", {
      who: "mara/scout",
      since: T0 + HOUR,
      repo: null,
      repoId: null,
      href: "/agents/mara/scout#question",
      act: "Answer",
      step: { wants, what, why: "", waits: true, held: true },
    });
  const session = needs(
    asks("mara/scout", { why: "session", asked_on: null, since: at(0) }),
  );
  const rows = waitingOf(
    from({ needs: session, ready: [held("run a command", "make deploy")] }),
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.step, "make deploy");
  assert.equal(
    rows[0].words,
    "Asks to run a command, and does nothing else until you answer.",
  );
  assert.equal(rows[0].since, T0);
  assert.equal(rows[0].act?.href, "/agents/mara/scout#question");
  // One with choices is a question, quoted, and no command.
  const [choice] = waitingOf(
    from({ ready: [held("ask you something", "Feet or meters?")] }),
  );
  assert.equal(choice?.quote, "Feet or meters?");
  assert.equal(choice.step, undefined);
  assert.equal(
    choice.words,
    "Asks you a question, and does nothing else until you answer.",
  );
  // One that came without its words is a question all the same, with nothing to quote.
  const [bare] = waitingOf(from({ ready: [held("", "")] }));
  assert.equal(bare?.words, choice.words);
  assert.equal(bare.quote, null);
  // What it asked in a comment is another question, and stays.
  const [comment] = waitingOf(
    from({
      needs: needs(asks("mara/scout")),
      ready: [held("run a command", "make deploy")],
    }),
  );
  assert.equal(comment?.step, undefined);
});

void test("one that says its goal is done leads to the work it gave, by its title and how that stands (githost#157)", () => {
  const [row] = waitingOf(
    from({
      led: [
        led("mara/ebb", {
          asksYou: null,
          ask: null,
          saysDone: T0,
          goal: {
            setAt: 1,
            sentence: "A page with tomorrow's tides",
            state: "says_done",
            titled: true,
            doneBy: null,
            shows: [{ kind: "pull_request", ref: "mara/tides#2" }],
          },
        }),
      ],
      links: new Map([
        [
          "mara/tides#2",
          {
            repo: "mara/tides",
            title: "Tomorrow's tides",
            isPull: true,
            state: "open",
          },
        ],
      ]),
    }),
  );
  // An issue is often named after the trouble, which nobody's goal is.
  assert.equal(
    row?.words,
    "It says it's done with “A page with tomorrow's tides”, and waits for your Done or Not yet.",
  );
  assert.deepEqual(row.shows, [
    {
      before: "pull request",
      name: "Tomorrow's tides",
      href: "/mara/tides/pull/2",
      after: "not merged yet",
    },
  ]);
});

void test("what an agent says a command is for is said beside it, as its own words (githost#157)", () => {
  const row = (why: string, wants = "run a command") =>
    waitingOf(
      from({
        ready: [
          line("permission", {
            who: "mara/scout",
            repo: null,
            step: {
              wants,
              what: "npm install sharp",
              why,
              waits: true,
              held: true,
            },
          }),
        ],
      }),
    )[0];
  assert.equal(
    row("Makes the photos smaller")?.why,
    "Makes the photos smaller",
  );
  assert.equal(row("")?.why, undefined);
  assert.equal(row("Pick one", "ask you something")?.why, undefined);
});

void test("one that says it's done and gave nothing that shows it leads to what it last pushed since it was asked (githost#1114)", () => {
  const says = (
    ref: string | null,
    byYou: boolean,
    over: Partial<WaitingFrom["led"][number]> = {},
  ) =>
    waitingOf(
      from({
        led: [
          led("mara/ebb", {
            asksYou: null,
            ask: null,
            saysDone: T0,
            goal: {
              setAt: 1,
              sentence: "Shorten the page",
              state: "says_done",
              doneBy: null,
              ...(byYou ? { byYou: true as const } : {}),
              shows: ref === null ? [] : [{ kind: "commit", ref }],
            },
            pushed: {
              repoId: 5,
              repo: "mara/tides",
              on: { branch: "main", oid: "a".repeat(40) },
              title: "Make our page shorter",
              at: T0,
            },
            ...over,
          }),
        ],
      }),
    )[0];
  assert.deepEqual(says(null, true)?.pushed, {
    title: "Make our page shorter",
    href: `/mara/tides/commit/${"a".repeat(40)}`,
    branch: "main",
    repo: "mara/tides",
    at: T0,
    byYou: true,
  });
  assert.equal(says(null, false)?.pushed?.byYou, false);
  // Looking comes before answering, so it has a button of its own.
  assert.equal(says(null, true)?.look?.title, "Make our page shorter");
  assert.equal(says("mara/tides@aaaaaaa", true)?.act?.label, "Look and answer");
  assert.equal(says(null, true)?.act?.label, "Answer");
  // What it merged itself.
  const merged = says(null, true, {
    pushed: {
      repoId: 5,
      repo: "mara/tides",
      on: { pull: 3 },
      title: "Tides",
      at: T0,
    },
  });
  assert.equal(merged?.pushed?.href, "/mara/tides/pull/3");
  assert.equal(merged.pushed.branch, null);
  // What it gave is what to look at, and so is work it left open.
  assert.equal(says("mara/tides@aaaaaaa", true)?.pushed, undefined);
  const left = says(null, true, {
    unasked: {
      repoId: 5,
      repo: "mara/tides",
      number: 2,
      title: "Tides",
      since: T0,
    },
  });
  assert.equal(left?.on?.href, "/mara/tides/pull/2");
  assert.equal(left.pushed, undefined);
  assert.equal(left.look, undefined);
  // With nothing pushed, what it found may be in its words on the issue it was set on.
  const words = says(null, true, {
    pushed: null,
    goal: {
      setAt: 1,
      sentence: "Find the best boat",
      state: "says_done",
      doneBy: null,
      shows: [],
      on: { repo: "mara/tides", number: 7 },
    },
  });
  assert.equal(words?.pushed, undefined);
  assert.deepEqual(words?.saidOn, {
    title: "Find the best boat",
    href: "/mara/tides/issues/7",
  });
});

void test("one job is one row: work an agent says is done, or asks about, and asks to have looked at (githost#1038)", () => {
  const review = (over: Partial<ReadyLine> = {}) =>
    line("review", {
      who: "mara/ebb",
      title: "Tomorrow's tides",
      href: "/mara/tides/pull/2/files",
      ...over,
    });
  const says = (shows: readonly string[], ...ready: ReadyLine[]) =>
    waitingOf(
      from({
        led: [
          led("mara/ebb", {
            asksYou: null,
            ask: null,
            saysDone: T0,
            goal: {
              setAt: 1,
              sentence: "A page with tomorrow's tides",
              state: "says_done",
              titled: true,
              doneBy: null,
              shows: shows.map((ref) => ({ kind: "pull_request", ref })),
            },
          }),
        ],
        links: new Map(
          [2, 3].map((n) => [
            `mara/tides#${String(n)}`,
            {
              repo: "mara/tides",
              title: "Tomorrow's tides",
              isPull: true,
              state: "open",
            },
          ]),
        ),
        ready,
      }),
    );
  const [row, ...more] = says(["mara/tides#2"], review());
  assert.deepEqual(more, []);
  assert.equal(
    row?.words,
    "It says it's done with “A page with tomorrow's tides”, and asks you to look at",
  );
  assert.deepEqual(row.on, {
    title: "Tomorrow's tides",
    href: "/mara/tides/pull/2",
  });
  assert.equal(row.then, "and merge it");
  assert.deepEqual(row.shows, []);
  assert.deepEqual(row.act, {
    label: "Look at it",
    href: "/mara/tides/pull/2",
  });
  // What else it gave is still there to look at, and other work it asks about is a job of its own.
  assert.equal(
    says(["mara/tides#2", "mara/tides#3"], review())[0]?.shows?.length,
    1,
  );
  assert.equal(says(["mara/tides#3"], review()).length, 2);
  // By itself, it's said the same way. In an organization's repository, whether they may merge isn't known.
  const alone = (over: Partial<ReadyLine>) =>
    waitingOf(from({ ready: [review(over)] }))[0];
  assert.equal(alone({})?.words, "Asks you to look at");
  // In a line by itself the title comes first, so the words end by themselves (githost#1152).
  const byItself = alone({});
  assert.ok(byItself !== undefined);
  assert.equal(briefOf(byItself).says, "asks you to look at this");
  assert.equal(alone({})?.then, "and merge it");
  assert.equal(alone({ repo: "harbor/tides" })?.then, "");
  // Somebody else's work is a review, as ever.
  assert.equal(alone({ who: "nora" })?.words, "Asks for your review of");
  assert.equal(alone({ who: "nora" })?.act?.label, "Open");
  assert.equal(alone({ who: "nora/kit" })?.words, "Asks for your review of");
  // An organization's agent that asks them has one thing for them to do too.
  const theirs = {
    who: "harbor/ebb",
    repo: "harbor/tides",
    organizations: true,
  } as const;
  assert.equal(alone(theirs)?.words, "Asks you to look at");
  assert.equal(alone(theirs)?.then, "");
  // Beside a question it stopped for, the one review is in its row; two may be two jobs.
  const asked = (...ready: ReadyLine[]) =>
    waitingOf(from({ needs: needs(asks("mara/ebb")), ready }));
  const [question, ...rest] = asked(review());
  assert.deepEqual(rest, []);
  assert.equal(question?.also?.href, "/mara/tides/pull/2");
  assert.equal(question.done, undefined);
  // One that has said it's done as well says that with it.
  const both = waitingOf(
    from({
      led: [led("mara/ebb", { saysDone: T0 })],
      ready: [review()],
    }),
  );
  assert.equal(both.length, 1);
  assert.equal(both[0]?.also?.href, "/mara/tides/pull/2");
  assert.equal(both[0].done, true);
  assert.equal(
    asked(review(), review({ href: "/mara/tides/pull/3/files" })).length,
    3,
  );
});

void test("an agent that waits for a Done and has read what you wrote since says where its answer is (githost#981)", () => {
  const heardYou = { at: T0 + 5, wroteAt: null };
  const row = (over: Partial<Led>) =>
    waitingOf(
      from({
        led: [
          led("mara/ebb", { asksYou: null, saysDone: T0, ask: null, ...over }),
        ],
      }),
    )[0]?.heardYou;
  assert.deepEqual(row({ heardYou }), heardYou);
  assert.equal(row({}), undefined);
});

void test("a question they closed a moment ago isn't counted as waiting, though its row still says so (githost#1098)", () => {
  const rows = waitingOf(
    from({ needs: needs(asks("mara/ebb"), asks("mara/flow")) }),
  );
  const [first, second] = rows;
  assert.ok(first !== undefined && second !== undefined);
  assert.notEqual(first.closes, undefined);
  const closedAt = T0 + 30 * HOUR;
  const page = new URL(
    afterClose(
      "/",
      { done: "Closed." },
      { login: first.who ?? "", on: first.closes ?? null },
      closedAt,
    ),
    "http://page",
  );
  const now = closedAt + 1_000;
  assert.deepEqual(stillWaiting(rows, new URL("http://page/"), now), rows);
  assert.deepEqual(stillWaiting(rows, page, now), [second]);
  // It waits for something else as well.
  const more = { ...first, others: 1 };
  assert.deepEqual(stillWaiting([more], page, now), [more]);
  // Its account never took it: it waits after all.
  assert.deepEqual(stillWaiting(rows, page, closedAt + HOUR), rows);
});

void test("a start that waits for the reader's computer can be called off, and its row goes then (githost/githost#1156)", () => {
  const ask = (lasts?: true) => ({
    id: 1,
    since: T0,
    on: "computer",
    repoId: null,
    thing: "offline",
    machine: { name: "laptop", displayName: "laptop" },
    lasts,
  });
  const rowsOf = (lasts?: true) =>
    waitingOf(
      from({
        led: [
          led("mara/night-build", {
            asksYou: T0,
            ask: ask(lasts),
          }),
        ],
      }),
    );
  // An agent's start ends by itself after a while, so there's nothing to call off.
  assert.equal(rowsOf()[0]?.callsOff, undefined);
  const rows = rowsOf(true);
  assert.equal(rows[0]?.callsOff, true);
  assert.equal(rows[0].asked, undefined);
  // What they'd be calling off, as they asked for it.
  const [worded] = waitingOf(
    from({
      led: [
        led("mara/night-build", {
          asksYou: T0,
          ask: { ...ask(true), words: "Build the site tonight" },
        }),
      ],
    }),
  );
  assert.equal(worded?.asked, "Build the site tonight");
  // Theirs like any other, and named by their words where it has one line (githost#1130).
  assert.equal(worded.byYou, true);
  assert.equal(briefOf(worded).title, "Build the site tonight");
  const closedAt = T0 + HOUR;
  const page = new URL(
    afterClose(
      "/",
      { done: "x" },
      { login: "mara/night-build", on: CALLED_OFF },
      closedAt,
    ),
    "http://page",
  );
  assert.deepEqual(withoutCalledOff(rows, page, closedAt + 1000), []);
  assert.deepEqual(withoutCalledOff(rows, page, closedAt + HOUR), rows);
  // A question closed where githost can't tell which isn't a start called off.
  const question = new URL(
    afterClose(
      "/",
      { done: "x" },
      { login: "mara/night-build", on: null },
      closedAt,
    ),
    "http://page",
  );
  assert.deepEqual(withoutCalledOff(rows, question, closedAt + 1000), rows);
  // Its own row hears first that it's called off, and the list of what waits for them a moment later: it isn't said to wait.
  const later = (now: Pick<Led, "ask" | "asksYou">) =>
    waitingOf(
      from({
        led: [led("mara/night-build", now)],
        needs: needs(
          asks("mara/night-build", { why: "computer", asked_on: null }),
        ),
      }),
    ).length;
  assert.equal(later({ ask: null, asksYou: null }), 0);
  assert.equal(later({ ask: ask(true), asksYou: T0 }), 1);
});

void test("a title that ends a sentence itself gets no second period (githost#388)", () => {
  assert.equal(endOf("Stream large files"), ".");
  assert.equal(endOf("acceptance/atlas#4"), ".");
  assert.equal(endOf("A page where neighbors reserve seats."), "");
  assert.equal(endOf("Which format should the export use?"), "");
});

void test("an approved change that only waits for the reader's Merge says so, whoever's agent made it (githost#1197)", () => {
  const change = {
    accountId: 9,
    approvers: [8],
    repoId: 5,
    repo: "mara/tides",
    number: 2,
    title: "The café is closed on Monday",
    since: T0,
    who: "oss/helper",
    by: ["oss/lead"],
  };
  const [row, ...more] = waitingOf(from({ toMerge: [change] }));
  assert.deepEqual(more, []);
  assert.equal(row?.who, "oss/helper");
  assert.equal(row.words, "Ready for you to merge:");
  assert.deepEqual(row.on, {
    title: "The café is closed on Monday",
    href: "/mara/tides/pull/2",
  });
  assert.equal(row.then, "approved by oss/lead");
  assert.deepEqual(row.act, {
    label: "Look and merge",
    href: "/mara/tides/pull/2",
  });
  assert.equal(row.closes, undefined);
  assert.equal(briefOf(row).says, "has a change ready for you to merge");
  // Their own agents go by their own names, and they by "you".
  const [own] = waitingOf(
    from({ toMerge: [{ ...change, by: ["mara", "mara/lead"] }] }),
  );
  assert.equal(own?.then, "approved by you and lead");
  // Asked for their review of it too, it's one row.
  assert.deepEqual(
    keys({
      toMerge: [change],
      ready: [
        line("review", { who: "mara/ebb", href: "/mara/tides/pull/2/files" }),
      ],
    }),
    ["review /mara/tides/pull/2/files"],
  );
  // Given as what shows that its lead is done, it's in the lead's row, with both ways on.
  const done = waitingOf(
    from({
      toMerge: [{ ...change, who: "mara/hand", by: ["mara/ebb"] }],
      led: [
        led("mara/ebb", {
          asksYou: null,
          ask: null,
          saysDone: T0,
          goal: {
            setAt: 1,
            sentence: "Say when the café is closed",
            state: "says_done",
            doneBy: null,
            shows: [{ kind: "pull_request", ref: "mara/tides#2" }],
          },
        }),
      ],
      links: new Map([
        [
          "mara/tides#2",
          {
            repo: "mara/tides",
            title: "The café is closed on Monday",
            isPull: true,
            state: "open" as const,
          },
        ],
      ]),
    }),
  );
  assert.equal(done.length, 1);
  assert.equal(done[0]?.act?.label, "Answer");
  assert.equal(done[0].look, undefined);
  assert.equal(done[0].also?.merge?.words, "Ready for you to merge:");
  assert.equal(done[0].also.href, "/mara/tides/pull/2");
});

void test("an approved change that something is in the way of stays, with one press that sees to it (githost#1197)", () => {
  const change = {
    accountId: 9,
    approvers: [],
    repoId: 5,
    repo: "mara/tides",
    number: 2,
    title: "The café is closed on Monday",
    since: T0,
    who: "oss/helper",
    by: [],
  };
  const at = { head: "0123456789abcdef", base: "main" };
  const row = (mend: Mend) =>
    waitingOf(from({ toMerge: [{ ...change, mend }] }))[0];
  const conflicts = row({ why: "conflicts", at });
  assert.equal(
    conflicts?.words,
    "Approved, but another change went in first, and this one doesn't fit any more:",
  );
  assert.equal(conflicts.act?.label, "Ask helper to fix it");
  // As its own page asks, so that page says that it was asked.
  assert.deepEqual(conflicts.sends, {
    action: "comment",
    body: "@oss/helper 01234567 conflicts with `main`. Please rebase onto `main` and push.",
  });
  assert.equal(
    briefOf(conflicts).says,
    "has a change that doesn't fit any more",
  );
  const behind = row({ why: "behind", at });
  assert.equal(behind?.act?.label, "Bring it up to date");
  assert.deepEqual(behind.sends, { action: "update-branch", head: at.head });
  assert.equal(briefOf(behind).says, "has a change to bring up to date");
  // Nobody approved it: they were only asked to look at it.
  assert.equal(
    row({ why: "conflicts", at, asked: true })?.words,
    "Another change went in first, and this one doesn't fit any more:",
  );
  // Its repository didn't say where it is: the page does.
  assert.equal(row({ why: "conflicts" })?.act?.label, "Look at it");
  assert.equal(row({ why: "conflicts" })?.sends, undefined);
});

void test("one change is one row, asked about in a comment and for a review, and says there that it fits no more (githost#1197)", () => {
  const page = "/mara/tides/pull/2";
  const title = "Move the fair to the meadow";
  // Its account calls a pull request an issue there.
  const on = { repository_id: 5, type: "Issue" as const, number: 2 };
  const seen = (over: Partial<WaitingFrom>) =>
    waitingOf(
      from({
        needs: needs(asks("mara/ebb", { why: "mention", asked_on: on })),
        names: new Map([[5, "mara/tides"]]),
        ...over,
      }),
    );
  const [row, ...more] = seen({
    ready: [line("review", { who: "mara/ebb", title, href: `${page}/files` })],
  });
  assert.deepEqual(more, []);
  assert.equal(row?.on?.title, title);
  assert.equal(row.then, "which it asks you to look at and merge");
  assert.equal(row.also, undefined);
  const change = {
    accountId: 9,
    approvers: [],
    repoId: 5,
    repo: "mara/tides",
    number: 2,
    title,
    since: T0,
    who: "mara/ebb",
    by: [],
    mend: { why: "conflicts" as const, asked: true as const },
  };
  const [now, ...others] = seen({ toMerge: [change] });
  assert.deepEqual(others, []);
  assert.equal(now?.on?.title, title);
  assert.equal(
    now.then,
    "which doesn't fit any more, since another change went in first",
  );
});

void test("work an agent left open with nobody asked to look at it waits for whoever leads that agent (githost#1113)", () => {
  const unasked = {
    repoId: 5,
    repo: "mara/tides",
    number: 2,
    title: "Tomorrow's tides",
    since: T0,
  };
  const idle = { asksYou: null, ask: null, unasked } as const;
  const [row, ...more] = waitingOf(from({ led: [led("mara/ebb", idle)] }));
  assert.deepEqual(more, []);
  assert.equal(row?.words, "Proposes");
  assert.deepEqual(row.on, {
    title: "Tomorrow's tides",
    href: "/mara/tides/pull/2",
  });
  assert.equal(
    row.then,
    "but asked nobody to look. Nothing changes until it's merged",
  );
  assert.equal(row.act?.label, "Look at it");
  assert.equal(row.closes, undefined);
  // After what somebody asked for, however long it has waited.
  assert.deepEqual(
    keys({
      led: [led("mara/ebb", idle), led("mara/lead")],
      ready: [
        line("invitation", { since: T0 + HOUR, href: "/mara/invitations" }),
      ],
    }),
    ["mara/lead", "invitation /mara/invitations", "mara/ebb"],
  );
  // Where the reader can't open it, nothing is said of it.
  assert.deepEqual(
    keys({
      led: [led("mara/ebb", { ...idle, unasked: { ...unasked, repo: null } })],
    }),
    [],
  );
  // Once it asks for the review, that's the one row.
  const asked = waitingOf(
    from({
      led: [led("mara/ebb", idle)],
      ready: [
        line("review", {
          who: "mara/ebb",
          title: "Tomorrow's tides",
          href: "/mara/tides/pull/2/files",
        }),
      ],
    }),
  );
  assert.deepEqual(
    asked.map((r) => r.words),
    ["Asks you to look at"],
  );
  // One that asked a question too has one row with both, and so has one that says it's done.
  const both = waitingOf(from({ led: [led("mara/ebb", { unasked })] }));
  assert.equal(both.length, 1);
  assert.equal(both[0]?.act?.label, "Answer there");
  assert.equal(both[0].also?.unasked, true);
  assert.equal(both[0].also.href, "/mara/tides/pull/2");
  const done = (ref: string) =>
    waitingOf(
      from({
        led: [
          led("mara/ebb", {
            ...idle,
            saysDone: T0,
            goal: {
              setAt: 1,
              sentence: "A page with tomorrow's tides",
              state: "says_done",
              titled: true,
              doneBy: null,
              shows: [{ kind: "pull_request", ref }],
            },
          }),
        ],
        links: new Map(
          [2, 3].map((n) => [
            `mara/tides#${String(n)}`,
            {
              repo: "mara/tides",
              title: "Tides",
              isPull: true,
              state: "open",
            },
          ]),
        ),
      }),
    );
  const [shown] = done("mara/tides#2");
  assert.equal(
    shown?.words,
    "It says it's done with “A page with tomorrow's tides”, and proposes",
  );
  assert.equal(
    shown.then,
    "but asked nobody to look. Nothing changes until it's merged",
  );
  assert.equal(shown.act?.label, "Look at it");
  assert.equal(shown.also, undefined);
  // Not what it gave as showing it: that and this are two things to look at.
  const [other] = done("mara/tides#3");
  assert.equal(other?.act?.label, "Answer");
  assert.equal(other.also?.href, "/mara/tides/pull/2");
});

void test("one commit is all it gave to show it's done: one button leads to it and its question (githost#1142)", () => {
  const row = (...refs: string[]) =>
    waitingOf(
      from({
        led: [
          led("mara/ebb", {
            asksYou: null,
            ask: null,
            saysDone: T0,
            goal: {
              sentence: "Put the hours up",
              state: "says_done",
              setAt: T0,
              doneBy: null,
              shows: refs.map((ref) => ({ kind: "commit" as const, ref })),
            },
          }),
        ],
      }),
    )[0];
  const one = row(`mara/tides@${"a".repeat(40)}`);
  assert.deepEqual(one?.act, {
    label: "Look and answer",
    href: "/agents/mara/ebb/answer",
  });
  assert.equal(one.look, undefined);
  assert.equal(one.shows, undefined);
  // Two are looked at one by one, and answered on its page.
  const two = row("mara/tides@aaaaaaa", "mara/tides@bbbbbbb");
  assert.equal(two?.act?.label, "Answer");
  assert.equal(two.shows?.length, 2);
});

void test("what the reader sent back doesn't wait for them, whatever their Inbox still says (githost#1142)", () => {
  const f = { needs: needs(asks("mara/ebb", { why: "goal" })) };
  assert.deepEqual(keys(f), ["mara/ebb"]);
  assert.deepEqual(keys({ ...f, sentBack: new Set(["mara/ebb"]) }), []);
});

void test("several who wait at one page are one row, a person first, placed by the oldest (githost#1162)", () => {
  const also = (who: string | null, hours: number, quote: string | null) => ({
    who,
    since: T0 + hours * HOUR,
    quote,
    href: "/mara/tides/issues/1#issuecomment-30",
  });
  const asked = line("mention", {
    who: "mara/reef",
    quote: "Feet or meters?",
    whole: { text: "Feet or meters?", paragraphs: 1 },
    since: T0 + 9 * HOUR,
    href: "/mara/tides/issues/1#issuecomment-31",
    also: [also("mara/kelp", 5, "Which chart?"), also("ines", 1, null)],
  });
  const other = line("mention", {
    who: "otto",
    quote: "And this?",
    since: T0 + 3 * HOUR,
    href: "/mara/tides/issues/2#issuecomment-40",
  });
  const rows = waitingOf(from({ ready: [other, asked] }));
  assert.deepEqual(
    rows.map((r) => [
      r.who,
      r.quote,
      r.whole,
      r.since,
      r.together?.map((q) => q.who),
    ]),
    [
      ["ines", null, undefined, T0 + HOUR, ["mara/reef", "mara/kelp"]],
      ["otto", "And this?", undefined, T0 + 3 * HOUR, undefined],
    ],
  );
  // An agent with a session waits for the same answer, so it has no second row; with another question, it keeps one.
  const withNeeds = (count: number) =>
    waitingOf(
      from({
        ready: [asked],
        needs: needs(asks("mara/reef", { other_questions_count: count })),
        asked: [there()],
      }),
    ).map((r) => r.who);
  assert.deepEqual(withNeeds(0), ["ines"]);
  assert.deepEqual(new Set(withNeeds(1)), new Set(["ines", "mara/reef"]));
});
