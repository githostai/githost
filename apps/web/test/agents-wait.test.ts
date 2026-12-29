// Which agents wait on the reader by how they stand, in Notifications' Ready for you (githost#793).
import assert from "node:assert/strict";
import { test } from "node:test";
import { waitOf } from "../src/lib/home/led.ts";
import { agentOf } from "../src/lib/inbox/subject.ts";

const at = {
  asksYou: null,
  saysDone: null,
  stopped: null,
  rests: null,
  since: [],
  team: null,
  goal: null,
  ask: null,
  asleep: false,
};
const stop = {
  act: "start" as const,
  budget: null,

  why: "its budget is spent",
  chosen: false,
  since: 5,
  until: null,
};

void test("a question, a goal said to be done, and a stop wait on the reader", () => {
  assert.equal(waitOf(at), null);
  assert.equal(waitOf({ ...at, asksYou: 3, saysDone: 4 })?.kind, "question");
  assert.deepEqual(
    waitOf({
      ...at,
      saysDone: 4,
      goal: {
        sentence: "Radius search ships",
        setAt: 1,
        state: "says_done",
        shows: [],
        doneBy: null,
      },
    }),
    {
      kind: "done",
      since: 4,
      says: "says its goal is done: “Radius search ships”",
      act: "answer",
      at: null,
    },
  );
  assert.deepEqual(waitOf({ ...at, asksYou: 3, stopped: stop }), {
    kind: "stopped",
    since: 5,
    says: "stopped: its budget is spent",
    act: "start",
    at: null,
  });
  // Out of money, it says how much, and what gets it going is funding it.
  assert.deepEqual(
    waitOf({ ...at, stopped: { ...stop, act: "fund", budget: 3_000_000 } }),
    {
      kind: "stopped",
      since: 5,
      says: "used up its budget of $3.00",
      act: "fund",
      at: null,
    },
  );
});

void test("one somebody stopped, or that goes on by itself, waits on nobody", () => {
  assert.equal(waitOf({ ...at, stopped: { ...stop, chosen: true } }), null);
  assert.equal(waitOf({ ...at, stopped: { ...stop, until: 9 } }), null);
});

void test("a notice's agent is the one whose page it opens", () => {
  const of = (html_url: string, type = "AccountNotice") =>
    agentOf({ type, html_url });
  assert.equal(of("https://githost.ai/agents/Ines/scout?fund=1"), "ines/scout");
  assert.equal(of("/settings/runners"), undefined);
  assert.equal(of("/agents/ines/scout", "Issue"), undefined);
});

void test("one whose start waits for the reader's computer says that, and not that it asked something", () => {
  const ask = {
    id: 1,
    since: 3,
    on: "computer",
    repoId: null,
    thing: "offline",
    machine: { name: "r1", displayName: "mara-laptop" },
  };
  assert.deepEqual(waitOf({ ...at, asksYou: 3, ask }), {
    kind: "question",
    since: 3,
    says: "is waiting for you to start mara-laptop",
    act: "open",
    at: {
      href: "/settings/runners?named=mara-laptop",
      label: "Open mara-laptop",
    },
  });
  const open = { ...ask, on: "session", thing: "question", machine: null };
  assert.equal(waitOf({ ...at, asksYou: 3, ask: open })?.act, "session");
});
