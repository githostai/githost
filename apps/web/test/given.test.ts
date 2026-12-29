// The agents an issue was given to without being assigned it (src/lib/repo/given.ts, githost#1194).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Listing } from "@githost/repo/tenant";
import { givenBeside, givenLine, givenWords } from "../src/lib/repo/given.ts";

const row = (more: Partial<Listing.Listed> = {}): Listing.Listed => ({
  accountId: 7,
  login: "ines/tide-keeper",
  name: "",
  createdAt: 1,
  path: "",
  depth: 0,
  creatorId: 1,
  headId: 1,
  created: 0,
  revokedAt: null,
  retiredAt: null,
  run: {
    state: "running",
    since: 1,
    session: "s",
    resting: null,
    cause: null,
    last: null,
  },
  asks: null,
  wroteBack: null,
  goal: "ines/atlas#12",
  held: null,
  stop: null,
  incident: null,
  offline: null,
  spend: null,
  choice: { model: null, effort: null, modelsAllowed: null, effortMax: null },
  machine: null,
  status: null,
  changedAt: 0,
  saidAt: 1,
  readyForYou: false,
  statusWithheld: false,
  statusElsewhere: false,
  spendWithheld: false,
  unavailable: false,
  goalWithheld: false,
  creatorLeft: false,
  mayCall: false,
  ...more,
});
const none: Listing.Listed["run"] = {
  state: "none",
  since: null,
  session: null,
  resting: null,
  cause: null,
  last: null,
};

void test("an agent started on an issue is said as it stands, with why only to who is told it", () => {
  const says = (more?: Partial<Listing.Listed>) => givenWords(row(more), 1_000);
  assert.equal(says(), "It's on this.");
  assert.equal(
    says({
      run: none,
      trying: { cause: "no-way-to-run", since: 5, until: null },
    }),
    "Started on this. It can't begin yet: it has no way to use Claude.",
  );
  // The same agent to a colleague, whom its home tells no cause.
  assert.equal(says({ run: none }), "Started on this. It hasn't begun yet.");
  assert.equal(
    says({
      incident: { cause: "budget", about: "account:1", since: 5, until: null },
    }),
    "It's on this, and can't go on.",
  );
  assert.equal(
    says({ unavailable: true }),
    "It's on this, and isn't available now.",
  );
  assert.equal(
    says({ stop: { at: 5, by: "ines", why: undefined, top: undefined } }),
    "It's on this, and is stopped.",
  );
  // Its turn over and its goal not done: whether agents under it carry on, where that's known (githost#1178).
  const idle = (teamWorks?: boolean) =>
    says({
      run: { ...none, state: "asleep", since: 5, session: "s1" },
      held: {
        state: "idle",
        sentence: "Name it",
        setBy: 1,
        setAt: 1,
        claim: null,
        lastCall: null,
        version: 1,
        idleSince: 5,
      },
      teamWorks,
    });
  assert.equal(
    idle(true),
    "It's on this, and stopped for now while agents it started work.",
  );
  assert.equal(idle(false), "It stopped, and hasn't called this done.");
  assert.equal(idle(), "It's on this.");
});

void test("it's said beside an open issue's assignees, and not of one of them, nor of a closed one", () => {
  const beside = (state: string, assignees: readonly number[]) =>
    givenBeside([row()], { state, assignees }, 1_000).map((g) => g.login);
  assert.deepEqual(beside("open", []), ["ines/tide-keeper"]);
  assert.deepEqual(beside("open", [8]), ["ines/tide-keeper"]);
  assert.deepEqual(beside("open", [7]), []);
  assert.deepEqual(beside("closed", []), []);
});

void test("the line under the title names two of them, and counts the rest", () => {
  assert.equal(givenLine(["scout"]), "Started on it: scout");
  assert.equal(givenLine(["scout", "reef"]), "Started on it: scout and reef");
  assert.equal(
    givenLine(["scout", "reef", "tern", "gull"]),
    "Started on it: scout, reef and 2 more",
  );
});
