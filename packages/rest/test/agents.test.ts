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

const runOf = (run: Listing.Run): unknown =>
  listedShape(
    ORIGIN,
    { login: "mona", type: "User" },
    { ...LISTED_ROW, accountId: AGENT, login: "helper", run, machine: null },
    undefined,
    { accounts: new Map(), agents: new Map() },
  ).run;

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
  const run = {
    since: 10,
    session: "s1",
    resting: null,
    cause: null,
    last: null,
  } as const;
  assert.equal(statusOf({ ...run, state: "running" }), "in_progress");
  assert.equal(statusOf({ ...run, state: "running", resting: 25 }), "waiting");
  assert.equal(statusOf({ ...run, state: "asleep" }), "waiting");
  assert.equal(statusOf({ ...run, state: "starting" }), "queued");
});

void test("one asked awake and waiting for a place to run in is queued, and one that's running isn't", () => {
  const run = {
    since: 10,
    session: "s1",
    resting: null,
    cause: null,
    last: null,
  } as const;
  assert.equal(statusOf({ ...run, state: "asleep" }, QUEUED), "queued");
  assert.equal(statusOf({ ...run, state: "starting" }, QUEUED), "queued");
  assert.equal(statusOf({ ...run, state: "running" }, QUEUED), "in_progress");
});

void test("one waiting for a place says so as its cause, and a start that's only booting names none (#452)", () => {
  const run = {
    since: 10,
    session: "s1",
    resting: null,
    cause: null,
    last: null,
  } as const;
  const causeOf = (
    r: Listing.Run,
    machine: Listing.Listed["machine"],
  ): unknown =>
    listedShape(
      ORIGIN,
      { login: "mona", type: "User" },
      { ...LISTED_ROW, accountId: AGENT, login: "helper", run: r, machine },
      undefined,
      { accounts: new Map(), agents: new Map() },
    ).run?.cause;
  assert.equal(causeOf({ ...run, state: "starting" }, QUEUED), "no-place");
  assert.equal(
    causeOf({ ...run, state: "asleep", cause: "budget" }, QUEUED),
    "no-place",
  );
  assert.equal(causeOf({ ...run, state: "starting" }, null), null);
  assert.equal(causeOf({ ...run, state: "running" }, QUEUED), null);
});

void test("with no live session, its run is the newest that ended, completed with its cause's conclusion (#209)", () => {
  const ended = {
    state: "none",
    since: 10,
    session: null,
    resting: null,
  } as const;
  assert.deepEqual(runOf({ ...ended, cause: "stopped", last: "s1" }), {
    id: "s1",
    status: "completed",
    conclusion: "cancelled",
    cause: "stopped",
    until: null,
    message: null,
    since: "1970-01-01T00:00:00Z",
  });
  assert.partialDeepStrictEqual(
    runOf({ ...ended, cause: "disk-full", last: "s1" }),
    {
      conclusion: "failure",
      cause: "disk-full",
    },
  );
  // One that only waits, or none named, ends a run as githostd says it: a failure.
  assert.partialDeepStrictEqual(
    runOf({ ...ended, cause: "budget", last: "s1" }),
    {
      conclusion: "failure",
    },
  );
  assert.partialDeepStrictEqual(runOf({ ...ended, cause: null, last: "s1" }), {
    conclusion: "failure",
    cause: "ended",
  });
  assert.equal(runOf({ ...ended, cause: null, last: null }), null);
});

void test("asleep, its run waits with a refused wake's cause (#209)", () => {
  assert.partialDeepStrictEqual(
    runOf({
      state: "asleep",
      since: 10,
      session: "s1",
      resting: null,
      cause: "no-model",
      last: null,
    }),
    { status: "waiting", conclusion: null, cause: "no-model" },
  );
});

void test("a list says who stopped an agent, when and why, as the agent's own user does", () => {
  const stoppedOf = (over: Partial<Listing.Listed>): unknown =>
    listedShape(
      ORIGIN,
      { login: "harbor", type: "Organization" },
      { ...LISTED_ROW, accountId: AGENT, login: "helper", ...over },
      undefined,
      { accounts: new Map(), agents: new Map() },
    ).stopped;
  const stop = { at: 0, by: "mona", why: "It kept opening issues" };
  assert.equal(stoppedOf({ stop: null }), null);
  assert.deepEqual(stoppedOf({ stop }), {
    reason: "stopped",
    by: "mona",
    at: "1970-01-01T00:00:00Z",
    why: "It kept opening issues",
  });
  // A token that doesn't read why is told that there's a reason, and not which.
  assert.deepEqual(
    stoppedOf({ stop: { at: 0, by: "mona", whyWithheld: true } }),
    {
      reason: "stopped",
      by: "mona",
      at: "1970-01-01T00:00:00Z",
      why: null,
      why_withheld: true,
    },
  );
  assert.deepEqual(stoppedOf({ stop, creatorLeft: true }), {
    reason: "creator_left",
    org: "harbor",
  });
  // Whoever doesn't read its statuses hears nothing of who or why.
  assert.deepEqual(stoppedOf({ stop: null, unavailable: true }), {
    reason: "unavailable",
  });
});
