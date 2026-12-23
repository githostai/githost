// Home's Waiting for you (lib/home/waiting.ts, githost/githost#388): one list of what stands still until the reader does
// something, whoever waits, the longest waiting first; and what they've answered already isn't in it.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Needs } from "@githost/rest/home";
import type { AskedThere } from "../src/lib/account/ask-words.ts";
import type { ReadyLine } from "../src/lib/home/ready.ts";
import {
  placesAsked,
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
});
const led = (login: string, over: Partial<Led> = {}): Led => ({
  login,
  agentId: 9,
  said: null,
  saidAt: 0,
  goal: null,
  asksYou: T0,
  saysDone: null,
  asleep: false,
  unstarted: false,
  ask: {
    id: 1,
    since: T0,
    on: "mention",
    repoId: 5,
    thing: "issue/1",
    machine: null,
  },
  wroteBack: null,
  inTurn: false,
  working: false,
  stopped: null,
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
  names: new Map([[5, "mara/tides"]]),
  self: 1,
  reader: "mara",
  ...over,
});
const keys = (f: Partial<WaitingFrom>) => waitingOf(from(f)).map((r) => r.key);

void test("the longest waiting comes first, whichever kind it is, and one that works on comes after them all", () => {
  assert.deepEqual(
    keys({
      led: [led("mara/lead", { asksYou: T0 + 3 * HOUR })],
      needs: needs(
        asks("mara/going", { since: at(-9), working: true }),
        asks("mara/ebb", { since: at(1) }),
      ),
      ready: [
        line("review", { who: "nora", href: "/r", since: T0 + 2 * HOUR }),
        line("invitation", { href: "/i", since: null }),
      ],
    }),
    ["mara/ebb", "review /r", "mara/lead", "invitation /i", "mara/going"],
  );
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
      { label: "Answer there", href },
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
  assert.equal(act("goal"), "/agents/mara/ebb#goal");
  assert.equal(act("message"), "/agents/mara/ebb#write-text");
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
