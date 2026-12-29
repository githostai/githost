// What a folded team says it has in it (src/lib/account/tree-fold.ts, githost#1130).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamAgent, TeamNode } from "../src/lib/account/team.ts";
import { inTeam } from "../src/lib/account/tree-fold.ts";

const standing = (is: TeamAgent["stands"]["is"]): TeamAgent["stands"] => ({
  is,
  since: 0,
  need: null,
  who: null,
  cause: null,
  until: null,
  waits: null,
  teamWorks: null,
  unread: false,
});
const AGENT: TeamAgent = {
  id: 1,
  login: "harbor/scout",
  depth: 1,
  started: 0,
  condition: {
    state: "running",
    label: null,
    why: null,
    chosen: false,
    since: null,
    session: null,
  },
  stands: standing("working"),
  yours: false,
  said: null,
  wordsWithheld: false,
  withheld: false,
  waits: null,
  job: null,
  spent: null,
  recent: null,
  budget: null,
  revoked: false,
};
const node = (
  agent: Partial<TeamAgent>,
  below: readonly TeamNode[] = [],
): TeamNode => ({ agent: { ...AGENT, ...agent }, below });
const stopped = (chosen: boolean): Partial<TeamAgent> => ({
  condition: { ...AGENT.condition, state: "stopped", why: "stopped", chosen },
  stands: standing("stopped"),
});

void test("everybody below counts, however deep, and so does each that's stuck", () => {
  const stuck = {
    stands: standing("stuck"),
  };
  assert.deepEqual(
    inTeam([node({}, [node({}, [node(stuck)])]), node(stopped(false))]),
    { agents: 4, yours: 0, stuck: 2 },
  );
});

void test("one that somebody stopped by choice isn't stuck, and one that waits for the reader is said once", () => {
  assert.deepEqual(
    inTeam([
      node(stopped(true)),
      node({
        yours: true,
        stands: standing("stuck"),
      }),
    ]),
    { agents: 2, yours: 1, stuck: 0 },
  );
  assert.deepEqual(inTeam([]), { agents: 0, yours: 0, stuck: 0 });
});
