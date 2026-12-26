// lib/account/answers.ts: which of an agent's words go under which message to it.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ANSWERS_ASKED,
  answersStamp,
  answersUnder,
  BEGINS_ARRIVING_MS,
  SETTLES_MS,
  toAsk,
  unsettled,
  ARRIVES_MS,
  type Doing,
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

/** The session is in the turn that read the messages. */
const IN_TURN: Doing = { session: "s1", working: true, since: 80 };
const placed = (
  messages: readonly Asked[],
  answers: readonly Answer[],
  doing: Doing | null = IN_TURN,
  now = 200,
) => answersUnder(messages, answers, doing, now);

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
    placed([note("1")], [answer("1", { first, last })]).get("1"),
    { kind: "said", session: "s1", words: [first, last], more: false },
  );
});

void test("somebody's messages that share an answer have it once, under the last; another person's has it too", () => {
  const last = words("Both done.", 50);
  const under = placed(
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
  const under = placed(
    [note("2"), note("1")],
    [answer("2", { last }), answer("1", { first, last })],
  );
  assert.deepEqual(under.get("1"), {
    kind: "said",
    session: "s1",
    words: [first],
    more: false,
  });
});

const seen = (more: number, ...ids: readonly string[]) => ({
  newest: ids.map((id) => ({ id })),
  more,
});

void test("the pictures it looked at come with the turn's last words, once", () => {
  const first = words("I'll look.", 10);
  const last = words("There.", 900);
  const all = seen(2, "b", "c", "d");
  // Asked for in the first, and the second came as it worked: its last words are under that.
  const under = placed(
    [note("2"), note("1")],
    [
      answer("2", { last, pictures: seen(0, "d") }),
      answer("1", { first, last, pictures: all }),
    ],
  );
  const [newer, older] = [under.get("2"), under.get("1")];
  assert.deepEqual(newer?.kind === "said" && newer.pictures, all);
  assert.equal(older?.kind === "said" && older.pictures, undefined);
  // Another person's has its own.
  const two = placed(
    [note("2", 8), note("1")],
    [answer("2", { last }), answer("1", { last, pictures: all })],
  );
  const theirs = two.get("2");
  assert.equal(theirs?.kind === "said" && theirs.pictures, undefined);
  const mine = two.get("1");
  assert.deepEqual(mine?.kind === "said" && mine.pictures, all);
});

void test("nothing said: working on it while the turn goes on, silent once it's over, and neither where auth says nothing", () => {
  const one = (a: readonly Answer[]) => placed([note("1")], a).get("1");
  assert.equal(one([answer("1", { over: false })])?.kind, "working");
  assert.equal(one([answer("1", {})])?.kind, "silent");
  // Read in an earlier turn, or in a session the page knows nothing of, and with none of it here.
  for (const doing of [
    { ...IN_TURN, since: 1e6 },
    { ...IN_TURN, session: "s2" },
    null,
  ])
    assert.equal(placed([note("1")], [], doing).size, 0);
  // Two taken in one after the other: the first's own turn ended with nothing said, and the answer is the second's.
  const two = placed(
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
    placed(
      [note("2"), old],
      [answer("2", { last: words("Both.", 5) }), answer("1", {})],
    ).get("1")?.kind,
    "silent",
  );
  // Nothing said to either yet: the newer alone says so.
  const none = placed(
    [note("2"), note("1")],
    [answer("2", { over: false }), answer("1", { over: false })],
  );
  assert.deepEqual([...none.keys()], ["2"]);
});

void test("an open page asks again while the turn goes on, and a little after for its last lines", () => {
  const again = (a: readonly Answer[], now: number) =>
    unsettled([note("1")], a, IN_TURN, now).of;
  assert.deepEqual(again([answer("1", { over: false })], 1e9), ["s1.d1"]);
  const said = answer("1", { last: words("Done.", 5, 1000) });
  assert.deepEqual(again([said], 1000 + SETTLES_MS - 1), ["s1.d1"]);
  assert.deepEqual(again([said], 1000 + SETTLES_MS), []);
});

void test("before its words are here: working on it in the turn that read it, then on their way, and silent only once they'd be here", () => {
  const rested: Doing = { session: "s1", working: false, since: 100 };
  const at = (a: readonly Answer[], doing: Doing | null, now: number) =>
    placed([note("1")], a, doing, now).get("1")?.kind;
  const going = [answer("1", { over: false })];
  for (const a of [[], going]) {
    assert.equal(at(a, IN_TURN, 200), "working");
    assert.equal(at(a, rested, 100 + SETTLES_MS - 1), "arriving");
    const asked = unsettled([note("1")], a, rested, 200);
    assert.deepEqual(asked.of, ["s1.d1"]);
    // With no entry, nothing asked would say that the wait is over: the page reads itself again then.
    assert.equal(asked.until, a === going ? null : 100 + BEGINS_ARRIVING_MS);
  }
  // A computer that keeps it back takes over a minute to say so.
  assert.equal(at([], rested, 100 + BEGINS_ARRIVING_MS - 1), "arriving");
  assert.equal(at([], rested, 100 + BEGINS_ARRIVING_MS), undefined);
  // auth says when all of the turn is here: until then nobody's told that it said nothing.
  assert.equal(at(going, rested, 1e9), "arriving");
  assert.equal(at(going, null, 200), "yet");
  assert.equal(at([answer("1", {})], rested, 200), "silent");
  // Read as the turn before this one went on, its answer isn't this turn's.
  assert.equal(at([], { ...IN_TURN, since: 1e6 }, 1e6), undefined);
});

void test("an open page asks again about a message just read, before any of its conversation is here", () => {
  const m = note("1");
  const from = m.heard?.at ?? 0;
  const at = (now: number) => unsettled([m], [], null, now).of;
  assert.deepEqual(at(from + ARRIVES_MS - 1), ["s1.d1"]);
  assert.deepEqual(at(from + ARRIVES_MS), []);
  // The page compares what comes with having had nothing.
  assert.notEqual(
    unsettled([m], [], null, from).stamp,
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
    unsettled([note("1")], [going], IN_TURN, 100).stamp,
    answersStamp([going]),
  );
});

void test("where the conversation stays on its computer, that, for what was read meanwhile", () => {
  const RESTS: Doing = { session: "s1", working: false, since: 100 };
  const held = (from: number, to: number | null, over = false) =>
    answer("1", { over, keptBackIn: { from, to } });
  const one = (a: Answer, doing: Doing | null, now = 1e9) =>
    placed([note("1")], [a], doing, now).get("1");
  const stays = (done: boolean) => ({ kind: "stays", session: "s1", done });
  // Read at 90, in a turn that goes on; then it's over, and later the agent is in another.
  assert.equal(one(held(0, null), IN_TURN)?.kind, "working");
  assert.deepEqual(one(held(0, null), RESTS), stays(true));
  assert.deepEqual(one(held(0, null), { ...IN_TURN, since: 1e8 }), stays(true));
  // A page that doesn't know what it's doing says only what auth does.
  assert.deepEqual(one(held(0, null), null), stays(false));
  assert.deepEqual(one(held(0, null, true), null), stays(true));
  // Read before any of it stayed, or since it comes again: nothing's known of it.
  assert.equal(one(held(1e5, null), RESTS), undefined);
  assert.equal(one(held(-1e5, -5e4), RESTS), undefined);
  // The computer's clock may be a few seconds off githost's.
  assert.deepEqual(one(held(5_000, null), RESTS), stays(true));
  assert.deepEqual(one(held(-1e5, -5_000), RESTS), stays(true));
  assert.deepEqual(one(held(80, 95), RESTS), stays(true));
});

void test("where the answer to one that came stays there, that, under what did come", () => {
  const first = words("I'll look.", 10);
  const more = placed(
    [note("1")],
    [answer("1", { first, keptBack: true })],
  ).get("1");
  assert.deepEqual(more, {
    kind: "said",
    session: "s1",
    words: [first],
    more: true,
  });
  // Two read one after the other each say it: neither has the other's answer.
  const under = placed(
    [note("2"), note("1")],
    [answer("2", { keptBack: true }), answer("1", { keptBack: true })],
    null,
  );
  assert.deepEqual(
    [...under.values()].map((u) => u.kind),
    ["stays", "stays"],
  );
});

void test("an open page hears once that what's said stays there, and asks no more once the turn is over", () => {
  const asked = [note("1")];
  const kept = (over: boolean) =>
    answer("1", { over, keptBackIn: { from: 0, to: null } });
  const before = unsettled(asked, [], IN_TURN, 200);
  assert.deepEqual(before.of, ["s1.d1"]);
  assert.notEqual(answersStamp([kept(false)]), before.stamp);
  assert.deepEqual(unsettled(asked, [kept(false)], IN_TURN, 200).of, ["s1.d1"]);
  assert.deepEqual(unsettled(asked, [kept(true)], null, 200).of, []);
});
