// lib/account/answers.ts: which of an agent's words go under which message to it.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ANSWERS_ASKED,
  answersStamp,
  answersUnder,
  SETTLES_MS,
  toAsk,
  unsettled,
  ARRIVES_MS,
  type Asked,
} from "../src/lib/account/answers.ts";

type Answer = Parameters<typeof answersStamp>[0][number];
const words = (text: string, from: number, at = 100) => ({
  text,
  cut: false,
  at,
  from,
  line: 0,
});
const note = (id: string, fromId = 7, byAgent = false): Asked => ({
  id,
  fromId,
  byAgent,
  heard: { at: 90, session: "s1", delivery: `d${id}` },
});
const answer = (id: string, over: Partial<Answer>): Answer => ({
  session: "s1",
  delivery: `d${id}`,
  over: true,
  ...over,
});

void test("asks about a person's messages it read in a session, and the newest of them at most", () => {
  assert.deepEqual(
    toAsk([
      note("2"),
      { ...note("3"), heard: null },
      { ...note("4"), heard: { at: 90, session: "s1", delivery: null } },
      note("5", 9, true),
      note("1"),
    ]),
    ["s1.d2", "s1.d1"],
  );
  const many = Array.from({ length: 30 }, (_, i) => note(String(i)));
  assert.equal(toAsk(many).length, ANSWERS_ASKED);
});

void test("what it said first, then the turn's last words", () => {
  const first = words("I'll look.", 10);
  const last = words("Low tide is at six.", 900);
  assert.deepEqual(
    answersUnder([note("1")], [answer("1", { first, last })]).get("1"),
    { kind: "said", session: "s1", words: [first, last] },
  );
});

void test("somebody's messages that share an answer have it once, under the last; another person's has it too", () => {
  const last = words("Both done.", 50);
  const under = answersUnder(
    [note("3"), note("2", 8), note("1")],
    ["3", "2", "1"].map((id) => answer(id, { last })),
  );
  assert.deepEqual([...under.keys()], ["3", "2", "1"]);
  assert.equal(under.get("2")?.kind, "said");
  assert.deepEqual(under.get("1"), { kind: "with", by: "3" });
});

void test("words of its own stay under an earlier message, and the shared ones go to the last", () => {
  const first = words("Yes.", 10);
  const last = words("All done.", 90);
  const under = answersUnder(
    [note("2"), note("1")],
    [answer("2", { last }), answer("1", { first, last })],
  );
  assert.deepEqual(under.get("1"), {
    kind: "said",
    session: "s1",
    words: [first],
  });
});

void test("nothing said: working on it while the turn goes on, silent once it's over, and neither where auth says nothing", () => {
  const one = (a: readonly Answer[]) => answersUnder([note("1")], a).get("1");
  assert.equal(one([answer("1", { over: false })])?.kind, "working");
  assert.equal(one([answer("1", {})])?.kind, "silent");
  assert.equal(one([]), undefined);
  // Two taken in one after the other: the first's own turn ended with nothing said, and the answer is the second's.
  const two = answersUnder(
    [note("2"), note("1")],
    [answer("2", { last: words("Both.", 5) }), answer("1", {})],
  );
  assert.deepEqual(two.get("1"), { kind: "with", by: "2" });
  // One it said nothing to an hour before the next stays as it was: that wasn't its answer.
  const old: Asked = {
    ...note("1"),
    heard: { at: 90 - 3_600_000, session: "s1", delivery: "d1" },
  };
  assert.equal(
    answersUnder(
      [note("2"), old],
      [answer("2", { last: words("Both.", 5) }), answer("1", {})],
    ).get("1")?.kind,
    "silent",
  );
  // Nothing said to either yet: the newer alone says so.
  const none = answersUnder(
    [note("2"), note("1")],
    [answer("2", { over: false }), answer("1", { over: false })],
  );
  assert.deepEqual([...none.keys()], ["2"]);
});

void test("an open page asks again while the turn goes on, and a little after for its last lines", () => {
  const again = (a: readonly Answer[], now: number) =>
    unsettled([note("1")], a, now).of;
  assert.deepEqual(again([answer("1", { over: false })], 1e9), ["s1.d1"]);
  const said = answer("1", { last: words("Done.", 5, 1000) });
  assert.deepEqual(again([said], 1000 + SETTLES_MS - 1), ["s1.d1"]);
  assert.deepEqual(again([said], 1000 + SETTLES_MS), []);
});

void test("an open page asks again about a message just read, before any of its conversation is here", () => {
  const m = note("1");
  const from = m.heard?.at ?? 0;
  const at = (now: number) => unsettled([m], [], now).of;
  assert.deepEqual(at(from + ARRIVES_MS - 1), ["s1.d1"]);
  assert.deepEqual(at(from + ARRIVES_MS), []);
  // The page compares what comes with having had nothing.
  assert.notEqual(
    unsettled([m], [], from).stamp,
    answersStamp([answer("1", { over: false })]),
  );
});

void test("what the page compares moves when words come and when the turn ends", () => {
  const stamps = [
    answer("1", { over: false }),
    answer("1", { over: false, first: words("Yes.", 5) }),
    answer("1", { first: words("Yes.", 5) }),
    answer("1", { first: words("Yes.", 5), last: words("Done.", 9) }),
  ].map((a) => answersStamp([a]));
  assert.equal(new Set(stamps).size, stamps.length);
  const going = answer("1", { over: false });
  assert.equal(
    unsettled([note("1")], [going], 100).stamp,
    answersStamp([going]),
  );
});
