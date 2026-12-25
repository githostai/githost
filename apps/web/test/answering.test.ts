// Coming to an issue to answer an agent's question there (lib/answering.ts, githost#1089).
import assert from "node:assert/strict";
import { test } from "node:test";
import { answering, toAnswer } from "../src/lib/answering.ts";

const said = (id: number, login: string, hour: number) => ({
  id,
  user: {
    login,
    type: login.includes("/") ? ("Bot" as const) : ("User" as const),
  },
  created_at: `2026-12-25T0${String(hour)}:00:00Z`,
});
const at = (answer: string) =>
  new URL(`https://githost.test/mara/tides/issues/4${answer}`);

void test("a link to a question's comment says that whoever follows it comes to answer", () => {
  assert.equal(
    toAnswer("/mara/tides/issues/4#issuecomment-41"),
    "/mara/tides/issues/4?answer=41#issuecomment-41",
  );
  // Anywhere else there's no such box to come to: a line's thread, the page alone, a message.
  for (const href of [
    "/mara/tides/pull/4#discussion_r41",
    "/mara/tides/issues/4",
    "/agents/mara/lead#write-text",
  ])
    assert.equal(toAnswer(href), href);
});

void test("the page finds whom it answers by the comment, and only while that has had no answer", () => {
  const question = said(41, "mara/lead", 2);
  const all = [said(40, "mara", 1), question, said(42, "sam", 3)];
  assert.equal(answering(at("?answer=41"), all, "mara"), question);
  // Not asked for, not here, a person's, their own, or signed out.
  assert.equal(answering(at(""), all, "mara"), undefined);
  assert.equal(answering(at("?answer=99"), all, "mara"), undefined);
  assert.equal(answering(at("?answer=42"), all, "mara"), undefined);
  assert.equal(answering(at("?answer=41"), all, "mara/lead"), undefined);
  assert.equal(answering(at("?answer=41"), all, undefined), undefined);
  // Answered since, the box is as ever.
  assert.equal(
    answering(at("?answer=41"), [...all, said(43, "mara", 4)], "mara"),
    undefined,
  );
});
