// Which of an agent's pushes to main were one job (githost#1114).
import assert from "node:assert/strict";
import { test } from "node:test";
import { issuesOf, jobOf, since } from "../src/lib/repo/one-job.ts";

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
