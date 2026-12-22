import assert from "node:assert/strict";
import { test } from "node:test";
import { type KeyHolder, whoHas } from "../src/lib/keys-held.ts";

const NOW = 1_000_000;
const agent = (agentId: number, until: number | null): KeyHolder => ({
  agentId,
  login: `ada/agent-${String(agentId)}`,
  from: "ada",
  fromViewer: true,
  until,
  stopped: false,
  fromNextStart: false,
  lastUsed: null,
  instead: [],
});
const repository = (agents: number) => ({
  repoId: 9,
  name: "ada/atlas",
  from: "ada",
  fromViewer: true,
  agents,
});

void test("whoHas: a key given to nobody", () => {
  const has = whoHas({ agents: [], repositories: [] }, NOW);
  assert.equal(has.nobody, true);
  assert.equal(has.lastEnded, undefined);
});

void test("whoHas: an agent has it through its last moment, and not after", () => {
  const held = { agents: [agent(1, NOW)], repositories: [] };
  assert.equal(whoHas(held, NOW - 1).nobody, false);
  assert.equal(whoHas(held, NOW).nobody, true);
});

void test("whoHas: when every use has ended, the last to end says why", () => {
  const held = {
    agents: [agent(1, NOW - 50), agent(2, NOW - 10), agent(3, NOW - 90)],
    repositories: [],
  };
  assert.equal(whoHas(held, NOW).lastEnded?.agentId, 2);
});

void test("whoHas: a repository where no agent can write gives it to nobody", () => {
  assert.equal(
    whoHas({ agents: [], repositories: [repository(0)] }, NOW).nobody,
    true,
  );
  assert.equal(
    whoHas({ agents: [], repositories: [repository(3)] }, NOW).nobody,
    false,
  );
});
