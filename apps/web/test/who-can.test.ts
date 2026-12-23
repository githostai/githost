import assert from "node:assert/strict";
import { test } from "node:test";
import { whoCanUse, type WhoFields } from "../src/lib/secrets/who-can.ts";

const yours: WhoFields = {
  org: undefined,
  agents: "all",
  agentCount: 0,
  visibility: "selected",
  repoCount: 0,
  held: true,
  hosts: "api.anthropic.com",
};
const harbors: WhoFields = { ...yours, org: "harbor", visibility: "private" };

void test("a person's key: which agents, whether they see it, and where it goes", () => {
  assert.equal(
    whoCanUse(yours),
    "All your agents can use this key. None of them sees it, and githost sends it only to api.anthropic.com.",
  );
  assert.equal(
    whoCanUse({ ...yours, agents: "selected" }),
    "No agent can use this key until you choose one.",
  );
  assert.equal(
    whoCanUse({ ...yours, agents: "selected", agentCount: 1 }),
    "The agent you chose can use this key. That agent never sees it, and githost sends it only to api.anthropic.com.",
  );
  assert.equal(
    whoCanUse({ ...yours, agents: "selected", agentCount: 3 }),
    "The 3 agents you chose can use this key. None of them sees it, and githost sends it only to api.anthropic.com.",
  );
});

void test("every host typed is said, and a key that isn't held back is one they can read", () => {
  assert.equal(
    whoCanUse({ ...yours, hosts: "api.anthropic.com\napi.example.com\n" }),
    "All your agents can use this key. None of them sees it, and githost sends it only to api.anthropic.com and api.example.com.",
  );
  assert.equal(
    whoCanUse({ ...yours, hosts: " " }),
    "All your agents can use this key. None of them sees it.",
  );
  assert.equal(
    whoCanUse({ ...yours, held: false }),
    "All your agents can use this key. They can read it, too.",
  );
});

void test("an organization's key: agents that can write in the repositories chosen", () => {
  assert.match(
    whoCanUse(harbors),
    /^Agents that can write to a private or internal repository of harbor's can use this key while they work there\. None/,
  );
  assert.match(
    whoCanUse({ ...harbors, visibility: "all" }),
    /to a repository of harbor's can/,
  );
  assert.equal(
    whoCanUse({ ...harbors, visibility: "selected" }),
    "No agent can use this key until you choose a repository.",
  );
  assert.match(
    whoCanUse({ ...harbors, visibility: "selected", repoCount: 2 }),
    /to a repository you chose can/,
  );
});
