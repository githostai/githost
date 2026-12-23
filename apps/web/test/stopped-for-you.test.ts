// The short rows on Home for agents somebody else started that have stopped for the reader (githost/githost#157).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Needs } from "@githost/rest/home";
import {
  STOPPED_SHOWN,
  stoppedForYou,
} from "../src/lib/home/stopped-for-you.ts";

type Agent = Needs["agents"][number];
const bot = (login: string): NonNullable<Agent["lead"]> => ({
  login,
  id: 1,
  type: "Bot",
  html_url: null,
});
const asks = (login: string, over: Partial<Agent> = {}): Agent => ({
  agent: bot(login),
  need: "asks",
  why: "mention",
  since: "2026-12-10T00:00:00Z",
  until: null,
  lead: null,
  working: false,
  started_by: bot("mara/tide-lead"),
  asked_on: { repository_id: 5, type: "Issue", number: 1 },
  ...over,
});
const needs = (...agents: Agent[]): Needs => ({
  as_of: "2026-12-11T00:00:00Z",
  stuck_count: 0,
  asks_count: agents.length,
  idle_count: 0,
  waits_count: 0,
  unheard_count: 0,
  more: false,
  groups: [],
  agents,
});
const NOBODY = new Set<string>();
/** The repositories the reader reads. */
const NAMES = new Map([[5, "mara/tides"]]);
const NONE = new Map<number, string>();

void test("one that stopped for the reader says which issue it asked on, who started it and where to answer", () => {
  const on = {
    login: "mara/ebb",
    title: "Feet or meters",
    href: "/mara/tides/issues/1",
  };
  assert.deepEqual(stoppedForYou(needs(asks("mara/ebb")), [on], NONE, NOBODY), [
    {
      login: "mara/ebb",
      since: Date.parse("2026-12-10T00:00:00Z"),
      startedBy: "mara/tide-lead",
      words: "Asked you on",
      on: { title: on.title, href: on.href },
      answer: { label: "Answer there", href: on.href, at: "" },
    },
  ]);
});

void test("one that goes on, that waits for a lead, that isn't known to have stopped, or that has a row already gets none", () => {
  const all = needs(
    asks("mara/a", { working: true }),
    asks("mara/b", { working: null }),
    asks("mara/c", { lead: bot("mara/tide-lead") }),
    asks("mara/d", { need: "stuck", why: "budget", working: null }),
    asks("mara/e"),
  );
  assert.deepEqual(stoppedForYou(all, [], NONE, new Set(["mara/e"])), []);
  assert.deepEqual(stoppedForYou(null, [], NONE, NOBODY), []);
});

void test("the longest waiting come first, and no more than fit", () => {
  const day = (n: number) => `2026-12-0${String(n)}T00:00:00Z`;
  const all = needs(
    ...[5, 2, 4, 3].map((n) => asks(`mara/a${String(n)}`, { since: day(n) })),
  );
  const shown = stoppedForYou(all, [], NONE, NOBODY);
  assert.equal(shown.length, STOPPED_SHOWN);
  assert.deepEqual(
    shown.map((r) => r.login),
    ["mara/a2", "mara/a3", "mara/a4"],
  );
});

void test("what it asked by anything but an issue is answered on its page", () => {
  const of = (why: string | null) =>
    stoppedForYou(needs(asks("mara/ebb", { why })), [], NONE, NOBODY)[0];
  assert.deepEqual(of("goal")?.answer, {
    label: "Answer",
    href: null,
    at: "#goal",
  });
  assert.equal(of("message")?.answer.at, "#write-text");
  assert.equal(of("mention")?.answer.label, "See what it asked");
  assert.match(of("computer")?.words ?? "", /on your computer/);
});

void test("with no title in what the Inbox read, the issue goes by its number, where the reader reads its repository", () => {
  const all = needs(
    asks("mara/a"),
    asks("mara/b", {
      since: "2026-12-10T01:00:00Z",
      asked_on: { repository_id: 5, type: "PullRequest", number: 7 },
    }),
    asks("mara/c", {
      since: "2026-12-10T02:00:00Z",
      asked_on: { repository_id: 6, type: "Issue", number: 1 },
    }),
  );
  assert.deepEqual(
    stoppedForYou(all, [], NAMES, NOBODY).map((r) => [
      r.on?.title,
      r.answer.href,
    ]),
    [
      ["mara/tides#1", "/mara/tides/issues/1"],
      ["mara/tides#7", "/mara/tides/pull/7"],
      [undefined, null],
    ],
  );
});
