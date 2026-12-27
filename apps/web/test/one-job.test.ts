// Which of an agent's pushes to main were one job (githost#1114).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  claimed,
  daysStanding,
  goalAt,
  issuesOf,
  jobOf,
  showsAll,
  since,
} from "../src/lib/repo/one-job.ts";

/** Pushes oldest first, each its commits' messages oldest first: commit 1 is the first of the first, and so on. */
const made = (
  ...pushes: string[][]
): {
  run: { old: string; new: string; at: number; title: null }[];
  commits: { oid: string; message: string }[];
} => {
  let n = 0;
  const commits: { oid: string; message: string }[] = [];
  const run = pushes.map((messages, i) => {
    const old = String(n);
    for (const message of messages) {
      n += 1;
      commits.unshift({ oid: String(n), message });
    }
    return { old, new: String(n), at: (i + 1) * 100, title: null };
  });
  return { run, commits };
};
/** The commits read for `oid`, newest first, where its issue was opened at `asked`. */
const read = (
  { run, commits }: ReturnType<typeof made>,
  oid: string,
  asked?: number,
): string[] | undefined => {
  const job = jobOf(run, commits, oid, "harbor/host");
  return job === undefined
    ? undefined
    : since(job, asked).flatMap((s) => s.commits.map((c) => c.oid));
};

void test("the tidying after the push that closes the issue is part of the job, from either", () => {
  const all = made(["Larger type", "Fixes #3"], ["Remove a stray file"]);
  for (const oid of ["1", "2", "3"])
    assert.deepEqual(read(all, oid, 50)?.toSorted(), ["1", "2", "3"], oid);
});

void test("what was there before the issue was opened isn't, or the page it made would look new", () => {
  const all = made(["The rates page"], ["Larger type"], ["Fixes #3"]);
  assert.deepEqual(read(all, "3", 150), ["2", "3"]);
  assert.deepEqual(read(all, "3"), ["3"], "nobody can say when it was opened");
  assert.deepEqual(
    read(all, "1", 150),
    ["1", "2", "3"],
    "its own is always in",
  );
});

void test("another issue's push ends it on both sides, and the same issue's doesn't", () => {
  const all = made(
    ["Fixes #2"],
    ["Fixes harbor/host#3"],
    ["A rule put back. Fixes #3"],
    ["Tidy"],
    ["Fixes #4"],
  );
  assert.deepEqual(read(all, "2", 0), ["2", "3", "4"]);
  assert.deepEqual(read(all, "1", 0), ["1"]);
  assert.deepEqual(read(all, "5", 0), ["4", "5"]);
});

void test("where none names an issue, a push stands alone, and the others are named beside it", () => {
  const all = made(["Larger type"], ["Remove a stray file"]);
  const job = jobOf(all.run, all.commits, "2", "harbor/host");
  assert.deepEqual(
    job?.beside.map((p) => p.new),
    ["1"],
  );
  assert.deepEqual(read(all, "2"), ["2"]);
});

void test("a push may say what it's for without closing it", () => {
  const all = made(["The prices\n\nRefs harbor/host#1"], ["Remove a file"]);
  assert.deepEqual(read(all, "2", 0), ["1", "2"]);
  const of = (m: string): string[] => issuesOf(m, "harbor/host");
  assert.deepEqual(of("Prices (#1)\n\nPart of Ada/site#2"), [
    "harbor/host#1",
    "ada/site#2",
  ]);
  assert.deepEqual(of("Fixes #3, after what #1 said (#2)"), ["harbor/host#3"]);
  assert.deepEqual(of("As in #7, 3 more"), []);
});

void test("a commit that isn't in them has no job", () => {
  assert.equal(read(made(["Fixes #3"]), "9"), undefined);
});

type Act = Parameters<typeof goalAt>[0][number];
let acts = 0;
const act = (
  at: number,
  version: number,
): Pick<Act, "seq" | "at" | "by"> & { version: number } => {
  acts += 1;
  return { seq: acts, at, by: 7, version };
};
const set = (at: number, version: number, number?: number): Act => ({
  ...act(at, version),
  kind: "set",
  goal: {
    sentence:
      number === undefined
        ? "Make it shorter"
        : `Harbor/host#${String(number)}`,
    body: number === undefined ? "Keep every rule." : null,
    issue: number === undefined ? null : { repository: "Harbor/host", number },
  },
});
const call = (
  at: number,
  version: number,
  verdict: "done" | "not_yet",
): Act => ({
  ...act(at, version),
  kind: "call",
  verdict,
  reason: "",
  evidence: [],
  overrules: null,
});
/** The commits read for `oid`, and its issues, under the goals of `history`, newest first. */
const under = (
  all: ReturnType<typeof made>,
  oid: string,
  history: readonly Act[],
): unknown[] => {
  const job = jobOf(all.run, all.commits, oid, "harbor/host", (at) =>
    goalAt(history, at, "harbor/host"),
  );
  assert.ok(job !== undefined);
  return [
    since(job, 0).flatMap((s) => s.commits.map((c) => c.oid)),
    job.issues,
    job.byGoal,
  ];
};

void test("the goal an agent had at a time", () => {
  const history = [
    set(900, 3),
    call(700, 2, "done"),
    call(600, 2, "not_yet"),
    set(500, 2, 4),
    set(100, 1, 3),
  ];
  const of = (at: number): string | undefined =>
    goalAt(history, at, "harbor/host")?.issue;
  assert.equal(of(50), undefined, "before the first");
  assert.equal(of(100), "harbor/host#3");
  assert.equal(of(650), "harbor/host#4", "called not yet, it goes on");
  assert.equal(of(800), undefined, "called done, it's over");
  assert.equal(
    goalAt(history, 950, "harbor/host")?.issue,
    undefined,
    "set in words",
  );
  assert.ok(goalAt(history, 950, "harbor/host") !== undefined);
});

void test("where no commit names an issue, the job is what was pushed under the goal", () => {
  // Pushes at 100, 200, 300 and 400.
  const all = made(["Before"], ["Shorter"], ["Tidy"], ["The next thing"]);
  const history = [set(350, 3, 4), set(150, 2, 3), set(50, 1, 2)];
  for (const oid of ["2", "3"])
    assert.deepEqual(under(all, oid, history), [
      ["2", "3"],
      ["harbor/host#3"],
      true,
    ]);
  assert.deepEqual(under(all, "4", history), [["4"], ["harbor/host#4"], true]);
});

void test("what a commit says goes before the goal, and isn't said of a push under another", () => {
  const all = made(["Shorter"], ["Fixes #9"], ["The next thing. Fixes #4"]);
  const history = [set(250, 2, 4), set(50, 1, 3)];
  assert.deepEqual(under(all, "1", history), [
    ["1", "2"],
    ["harbor/host#9"],
    false,
  ]);
  const apart = made(["Shorter"], ["The next thing. Fixes #4"]);
  assert.deepEqual(under(apart, "1", [set(150, 2, 4), set(50, 1, 3)]), [
    ["1"],
    ["harbor/host#3"],
    true,
  ]);
});

void test("the same issue named under a goal set again is still one job", () => {
  const all = made(["Refs #3"], ["Fixes #3"]);
  assert.deepEqual(under(all, "2", [set(150, 2), set(50, 1)]), [
    ["1", "2"],
    ["harbor/host#3"],
    false,
  ]);
});

void test("a goal that is another repository's issue is never named: its reader may not be able to read that one", () => {
  const history = [set(50, 1, 3)];
  const there = goalAt(history, 100, "harbor/site");
  assert.ok(there !== undefined, "it still tells one goal from the next");
  assert.equal(there.issue, undefined);
  assert.equal(there.said.words, undefined, "nor said as its words");
  assert.deepEqual(there.said.elsewhere, { repo: "Harbor/host", number: 3 });
});

void test("a goal set as an issue's name alone, with no issue beside it, is that issue", () => {
  const named: Act = {
    ...act(50, 1),
    kind: "set",
    goal: { sentence: "Harbor/host#3", body: null, issue: null },
  };
  const here = goalAt([named], 100, "harbor/host");
  assert.equal(here?.issue, "harbor/host#3");
  assert.equal(here.key, goalAt([set(50, 1, 3)], 100, "harbor/host")?.key);
  const there = goalAt([named], 100, "harbor/site");
  assert.equal(there?.issue, undefined);
  assert.equal(there?.said.words, undefined);
  assert.deepEqual(there?.said.elsewhere, { repo: "Harbor/host", number: 3 });
});

void test("a goal set in words: what was pushed under it is the job, and its words are said", () => {
  const all = made(["Before"], ["Shorter"], ["Tidy"], ["The next thing"]);
  const history = [set(350, 3), set(150, 2), set(50, 1)];
  for (const oid of ["2", "3"])
    assert.deepEqual(under(all, oid, history), [["2", "3"], [], true]);
  const said = goalAt(history, 200, "harbor/host")?.said;
  assert.equal(said?.words, "Make it shorter");
  assert.equal(said.body, "Keep every rule.");
  assert.equal(said.at, 150);
});

void test("a goal that had stood for days when its agent pushed: whole days, and nothing under one", () => {
  const day = 24 * 60 * 60 * 1000;
  assert.equal(daysStanding(0, day - 1), undefined);
  assert.equal(daysStanding(0, day), 1);
  assert.equal(daysStanding(day, 6.5 * day), 5);
  // Set by a clock a moment ahead of the push's.
  assert.equal(daysStanding(5, 0), undefined);
});

void test("which goal waits for an answer: the one it was pushed under, said to be done, and nothing since", () => {
  const claim = (at: number, version: number): Act => ({
    ...act(at, version),
    kind: "claim",
    evidence: [],
  });
  const first = set(100, 1, 3);
  const then = goalAt([first], 200, "harbor/host");
  const waits = (...since: Act[]): number | undefined =>
    claimed([...since, first], then, 200);
  assert.equal(waits(), undefined, "it hasn't said so");
  assert.equal(waits(claim(300, 1)), 1);
  assert.equal(waits(call(400, 1, "done"), claim(300, 1)), undefined);
  assert.equal(waits(call(400, 1, "not_yet"), claim(300, 1)), undefined);
  assert.equal(
    waits(claim(600, 1), call(400, 1, "not_yet"), claim(300, 1)),
    undefined,
    "sent back, and what waits now was pushed since",
  );
  assert.equal(
    claimed(
      [claim(600, 1), call(400, 1, "not_yet"), claim(300, 1), first],
      then,
      500,
    ),
    1,
    "sent back, pushed to again, and it says so again",
  );
  assert.equal(
    waits(claim(600, 2), set(500, 2, 4), call(400, 1, "done")),
    undefined,
    "it's another goal that waits",
  );
  assert.equal(claimed([claim(300, 1), first], undefined, 200), undefined);
});

void test("a comparison shows all of a job only from where its branch stood, with every file listed", () => {
  const compared = { listed: true, from: "stood" };
  assert.equal(showsAll(compared, { old: "stood" }), true);
  // Forced: the branch held "thrown away", and the comparison starts at the commit both sides have.
  assert.equal(showsAll(compared, { old: "thrown away" }), false);
  // The push that made the branch, and one that isn't known.
  assert.equal(showsAll(compared, { old: "0".repeat(40) }), false);
  assert.equal(showsAll(compared, undefined), false);
  assert.equal(
    showsAll({ ...compared, listed: false }, { old: "stood" }),
    false,
  );
});
