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

void test("one that stopped for the reader says which issue it asked on, who started it and where to answer", () => {
  const on = {
    login: "mara/ebb",
    title: "Feet or meters",
    href: "/mara/tides/issues/1",
  };
  assert.deepEqual(stoppedForYou(needs(asks("mara/ebb")), [on], NOBODY), [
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
  assert.deepEqual(stoppedForYou(all, [], new Set(["mara/e"])), []);
  assert.deepEqual(stoppedForYou(null, [], NOBODY), []);
});

void test("the longest waiting come first, and no more than fit", () => {
  const day = (n: number) => `2026-12-0${String(n)}T00:00:00Z`;
  const all = needs(
    ...[5, 2, 4, 3].map((n) => asks(`mara/a${String(n)}`, { since: day(n) })),
  );
  const shown = stoppedForYou(all, [], NOBODY);
  assert.equal(shown.length, STOPPED_SHOWN);
  assert.deepEqual(
    shown.map((r) => r.login),
    ["mara/a2", "mara/a3", "mara/a4"],
  );
});

void test("what it asked by anything but an issue is answered on its page", () => {
  const of = (why: string | null) =>
    stoppedForYou(needs(asks("mara/ebb", { why })), [], NOBODY)[0];
  assert.deepEqual(of("goal")?.answer, {
    label: "Answer",
    href: null,
    at: "#goal",
  });
  assert.equal(of("message")?.answer.at, "#write-text");
  assert.equal(of("mention")?.answer.label, "See what it asked");
  assert.match(of("computer")?.words ?? "", /on your computer/);
});
