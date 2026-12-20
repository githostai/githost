// An agent's run as the lists answer it (src/agents.ts listedShape): GitHub's run statuses, with a
// running session between turns read as waiting, as an asleep one is (githost#470).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Listing } from "@githost/repo/tenant";
import { listedShape } from "../src/agents.ts";
import { AGENT, LISTED_ROW, ORIGIN } from "./fakes.ts";

const statusOf = (run: Listing.Run): string | undefined =>
  listedShape(
    ORIGIN,
    { login: "mona", type: "User" },
    { ...LISTED_ROW, accountId: AGENT, login: "helper", run },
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
