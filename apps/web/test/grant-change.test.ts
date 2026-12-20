// Letting an agent start agents, or not, with everything else in its grant as it was
// (lib/account/grant-change.ts).

import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Agents from "@githost/auth/agents";
import { startingAgents } from "../src/lib/account/grant-change.ts";

const LIMITED: Agents.Grant = {
  scopes: { contents: "write", metadata: "read", agents: "write" },
  repos: [1, 2],
  refs: ["refs/heads/agent/*"],
  paths: ["docs/"],
  expiresAt: 5,
  makesRepos: true,
  models: ["claude-sonnet-5-5"],
  effort: "high",
};
const read = (
  grant: Agents.Grant | null,
  covers: Agents.Grant | null = grant,
): Agents.GrantAnswer => ({ grant, version: 1, covers, chosen: null });

void test("taking it away, and giving it back, moves nothing else", () => {
  const off = startingAgents(read(LIMITED), false, false);
  assert.ok(off !== undefined && off !== null);
  assert.deepEqual(off, {
    ...LIMITED,
    scopes: { contents: "write", metadata: "read" },
  });
  assert.deepEqual(startingAgents(read(off), true, false), LIMITED);
});

void test("what's so already saves nothing, since a save holds the agents below to it", () => {
  assert.equal(startingAgents(read(LIMITED), true, false), undefined);
  assert.equal(startingAgents(read(null), true, false), undefined);
});

void test("a person's agent nobody limited loses only that, and has no limit again once it's back", () => {
  const off = startingAgents(read(null), false, false);
  assert.ok(off !== undefined && off !== null);
  assert.equal(off.scopes["agents"], undefined);
  assert.equal(off.scopes["administration"], "write");
  assert.equal(off.repos, "all");
  assert.equal(off.makesRepos, true);
  assert.equal(startingAgents(read(off), true, false), null);
});

void test("an organization's agent is never sent no grant, which there is nearly nothing", () => {
  const unset: Agents.Grant = {
    ...LIMITED,
    scopes: { metadata: "read", contents: "read" },
    repos: "all",
    refs: null,
    paths: null,
    expiresAt: null,
    makesRepos: false,
    models: null,
    effort: null,
  };
  assert.deepEqual(startingAgents(read(null, unset), true, true), {
    ...unset,
    scopes: { ...unset.scopes, agents: "write" },
  });
  const off = startingAgents(read(null), false, false);
  assert.ok(off !== undefined && off !== null);
  assert.notEqual(startingAgents(read(off), true, true), null);
});
