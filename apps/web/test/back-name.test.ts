import assert from "node:assert/strict";
import { test } from "node:test";
import { backNameOf as named } from "../src/lib/back-name.ts";

const top = new Set(["agents", "codespaces", "settings"]);
const backNameOf = (path: string): string | undefined => named(path, top);

void test("a back link names the page it goes back to where githost can, and nothing where it can't", () => {
  assert.equal(backNameOf("/codespaces"), "your codespaces");
  assert.equal(
    backNameOf("/codespaces/new?repo=ada%2Fshop"),
    "your codespaces",
  );
  assert.equal(backNameOf("/agents/ada-bot"), "ada-bot");
  assert.equal(backNameOf("/agents/ada/ada-runs"), "ada-runs");
  assert.equal(backNameOf("/agents/ada%2Fada-runs"), "ada-runs");
  assert.equal(backNameOf("/agents/ada/ada-runs/messages#write"), "ada-runs");
  assert.equal(backNameOf("/agents/ada-bot/sessions/7"), "ada-bot");
  assert.equal(backNameOf("/acceptance/atlas/pull/3"), "acceptance/atlas");
  assert.equal(backNameOf("/agents/everyone"), undefined);
  assert.equal(backNameOf("/settings/runners"), undefined);
  assert.equal(backNameOf("/ada"), undefined);
  assert.equal(backNameOf("/"), undefined);
});
