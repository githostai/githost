// lib/account/went-on.ts: what an agent's history says as one session ends for another (githost/githost#981).
import assert from "node:assert/strict";
import { test } from "node:test";
import { wentOnOf } from "../src/lib/account/went-on.ts";

const s = (
  id: string,
  more: Partial<Parameters<typeof wentOnOf>[0][number]> = {},
) => ({
  id,
  renews: null,
  resumes: null,
  resumed: null,
  freshWhy: null,
  ...more,
});

void test("a restart that failed is no fresh session, and the start after it says the conversation went on", () => {
  const said = wentOnOf([
    s("s3", { resumes: "s1", resumed: true }),
    s("s2", { renews: "s1", resumes: "s1" }),
    s("s1"),
  ]);
  assert.equal(said.get("s1")?.ended, "Ended for a restart");
  assert.equal(said.get("s1")?.began, undefined);
  // It never came up: its line says that it couldn't start.
  assert.equal(said.get("s2")?.began, undefined);
  assert.equal(
    said.get("s3")?.began,
    "Started again, with the same conversation",
  );
});

void test("a fresh session says its conversation is new", () => {
  const said = wentOnOf([s("s2", { renews: "s1" }), s("s1")]);
  assert.equal(said.get("s1")?.ended, "Ended for a fresh session");
  assert.equal(said.get("s2")?.began, "Began a new conversation");
});

void test("one that was to go on and couldn't says why", () => {
  const said = wentOnOf([
    s("s2", {
      renews: "s1",
      resumes: "s1",
      resumed: false,
      freshWhy: "its conversation is gone",
    }),
    s("s1"),
  ]);
  assert.equal(said.get("s2")?.began, "Began a new conversation");
  assert.equal(
    said.get("s2")?.why,
    "It couldn't go on with the last one: its conversation is gone",
  );
  // githost-runner names the conversation by its id, which is nothing to a reader.
  const gone =
    "no conversation ddc27513-dcf3-4559-815c-ac8bb8c8a085 in its folder";
  assert.equal(
    wentOnOf([s("s2", { resumes: "s1", resumed: false, freshWhy: gone })]).get(
      "s2",
    )?.why,
    "It couldn't go on with the last one: that conversation is no longer on its computer",
  );
});
