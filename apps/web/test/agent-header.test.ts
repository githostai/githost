// What an agent's header says of one that's stopped (lib/account/agent-header.ts): who and when for a
// reader auth tells, and only that it isn't available for anyone else.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  headerOf,
  waitsFor,
  type HeaderFacts,
} from "../src/lib/account/agent-header.ts";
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
  uses: { keys: null, next: null, claudeLogin: null },
  goal: null,
  halt: null,
  unavailable: false,
  retired: null,
  resting: null,
  sessions: null,
  ...over,
});

const seen = (over: Partial<HeaderFacts>) =>
  headerOf(
    facts(over),
    { id: 2, login: "ines", signedIn: true },
    { fundedAt: null, now: 9 },
    [],
  );

void test("says nothing of an agent whose sessions the viewer can't read, unless it's stopped", () => {
  assert.equal(seen({}).stateKnown, false);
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
  assert.equal(seen({ unavailable: true, retired: {} }).state.label, "Retired");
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
  stopCause: null,
  endedBy: "ada",
  unheardSince: null,
  asleepWhy: null,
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
};

/** That agent as ada sees it. */
const ended = () =>
  headerOf(
    facts({
      sessions: {
        sessions: [endedSession],
        compact: { state: "none", since: null, session: null },
        live: undefined,
        budget: null,
        yourLogin: false,
      },
    }),
    { id: 1, login: "ada", signedIn: true },
    { fundedAt: null, now: 3_000 },
    [],
  );

void test("Fund… is offered only to someone signed in themselves: a browser a token opened is refused it (githost#677)", () => {
  const funds = (signedIn: boolean) =>
    headerOf(
      facts({
        may: { ...may, fund: true },
        sessions: {
          sessions: [endedSession],
          compact: { state: "none", since: null, session: null },
          live: undefined,
          budget: null,
          yourLogin: false,
        },
      }),
      { id: 1, login: "ada", signedIn },
      { fundedAt: null, now: 3_000 },
      [],
    ).canFund;
  assert.deepEqual([funds(true), funds(false)], [true, false]);
});

void test("an agent whose session she ended reads Session ended, and promises nothing more", () => {
  const head = ended();
  assert.deepEqual(
    [head.state.label, head.state.live, head.until],
    ["Session ended", false, null],
  );
});

void test("its box says when it reads what's written: working, done for now, and nothing it can't know", () => {
  const head = seen({});
  const at = (state: string, over: Partial<typeof head.state> = {}) =>
    waitsFor({
      ...head,
      stateKnown: true,
      state: { ...head.state, state, why: null, ...over },
    });
  assert.equal(at("running"), "scout reads this after the step it's on.");
  assert.equal(at("done"), "scout is done for now. This brings it back.");
  assert.equal(at("starting"), "scout is waking. It reads this as it starts.");
  // Nothing taking its messages, though it runs.
  assert.equal(
    at("running", { unheard: 5 }),
    "scout isn't getting messages now, so it waits.",
  );
  // Claude Code isn't open on its machine: the page says so, and nothing brings it back.
  assert.equal(at("done", { why: "Claude Code isn't open" }), null);
  assert.equal(waitsFor({ ...head, stateKnown: false }), null);
});
