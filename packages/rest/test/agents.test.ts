// An agent's run as the lists answer it (src/agents.ts listedShape): GitHub's run statuses, with a
// running session between turns read as waiting, as an asleep one is (githost#470).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Listing } from "@githost/repo/tenant";
import { listedShape } from "../src/agents.ts";
import { AGENT, LISTED_ROW, ORIGIN } from "./fakes.ts";

const QUEUED = {
  size: "standard-1",
  state: "Queued",
  since: 5,
  idleMinutes: null,
  repoId: null,
  mayOpen: false,
} as const;

const statusOf = (
  run: Listing.Run,
  machine: Listing.Listed["machine"] = null,
): string | undefined =>
  listedShape(
    ORIGIN,
    { login: "mona", type: "User" },
    { ...LISTED_ROW, accountId: AGENT, login: "helper", run, machine },
    undefined,
    { accounts: new Map(), agents: new Map() },
  ).run?.status;

void test("a running session is in progress in a turn, and waiting between turns as an asleep one is", () => {
  const run = { since: 10, session: "s1", resting: null } as const;
  assert.equal(statusOf({ ...run, state: "running" }), "in_progress");
  assert.equal(statusOf({ ...run, state: "running", resting: 25 }), "waiting");
  assert.equal(statusOf({ ...run, state: "asleep" }), "waiting");
  assert.equal(statusOf({ ...run, state: "starting" }), "queued");
});

void test("one asked awake and waiting for a place to run in is queued, and one that's running isn't", () => {
  const run = { since: 10, session: "s1", resting: null } as const;
  assert.equal(statusOf({ ...run, state: "asleep" }, QUEUED), "queued");
  assert.equal(statusOf({ ...run, state: "starting" }, QUEUED), "queued");
  assert.equal(statusOf({ ...run, state: "running" }, QUEUED), "in_progress");
});
