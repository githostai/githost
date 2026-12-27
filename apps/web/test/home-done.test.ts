import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DONE_SHOWN,
  doneBeside,
  doneOf,
  askedBeside,
  jobsBeside,
  jobsOf,
  sameTitle,
  type Done,
  type DoneJob,
} from "../src/lib/home/done.ts";

const one = (number: number): Done => ({
  kind: "issue",
  repo: "ada/trip",
  number,
  title: `Work ${String(number)}`,
  pull: null,
  see: null,
  work: null,
  at: 100 - number,
});
const some = (n: number): readonly Done[] =>
  Array.from({ length: n }, (_, i) => one(i + 1));

void test("what's ready to use isn't listed again as done, and the list says how many it leaves (githost#1135)", () => {
  const ready = [{ repo: "ada/trip", number: 2 }];
  const { done, doneLeft } = doneBeside(some(DONE_SHOWN + 3), [], ready, false);
  assert.deepEqual(
    done.map((d) => (d.kind === "issue" ? d.number : d.title)),
    [1, 3, 4, 5, 6],
  );
  assert.equal(doneLeft, 2);
  assert.equal(doneBeside(some(DONE_SHOWN + 1), [], ready, false).doneLeft, 0);
  assert.deepEqual(doneBeside([one(2)], [], ready, false), {
    done: [],
    doneLeft: 0,
  });
  // The same number in another repository is something else.
  assert.equal(
    doneBeside([one(2)], [], [{ repo: "ada/boat", number: 2 }], false).done
      .length,
    1,
  );
  // More than anybody counted.
  assert.equal(doneBeside(some(3), [], ready, true).doneLeft, null);
});

void test("a pull request that goes by its issue's title is known, so it's said once (githost#1135)", () => {
  assert.equal(sameTitle("Add a map", "Add a map "), true);
  assert.equal(sameTitle("Add a map", "add a map"), true);
  assert.equal(sameTitle("People can't find us", "Add a map"), false);
});

void test("an issue closed by a push leads to the commit, and one in a repository the viewer doesn't read isn't there (githost#1114)", () => {
  const closed = {
    repository_id: 7,
    issue: { number: 6, title: "Read a header row" },
    pull_number: null,
    pull_title: null,
    commit_id: "e".repeat(40),
    comment_id: null,
    closed_at: "2026-12-26T10:00:00Z",
  };
  const done = doneOf(
    [closed, { ...closed, repository_id: 8 }],
    new Map([[7, "ada/trip"]]),
  );
  assert.equal(done.length, 1);
  assert.deepEqual(done[0]?.see, {
    href: `/ada/trip/commit/${"e".repeat(40)}`,
    words: "See what changed",
  });
});

const ORIGIN = "https://githost.test";
const asked = {
  agent_id: 5,
  set_at: 40,
  words: "Put the opening hours on the boats page",
  issue: null,
  shown: { kind: "pull_request" as const, ref: "ada/trip#9" },
  done_at: "2026-12-26T10:00:00Z",
};
const jobs = (...all: Parameters<typeof jobsOf>[0][number][]): DoneJob[] =>
  jobsOf(
    all,
    new Map([[7, "ada/trip"]]),
    (id) => (id === 5 ? "ada/porter" : undefined),
    ORIGIN,
  );

void test("what you asked for yourself is in your words, and leads to what changed (githost#1154)", () => {
  const [job] = jobs(asked);
  assert.equal(job?.title, asked.words);
  assert.equal(job.agent, "ada/porter");
  assert.deepEqual(job.shown, {
    page: "/ada/trip/pull/9",
    changes: "/ada/trip/pull/9/files",
    work: { repo: "ada/trip", pull: 9 },
  });
  assert.match(job.href, /\/ada\/porter|ada\/porter/);
  const commit = { kind: "commit" as const, ref: `ada/trip@${"e".repeat(40)}` };
  assert.equal(
    jobs({ ...asked, shown: commit })[0]?.shown?.changes,
    `/ada/trip/commit/${"e".repeat(40)}`,
  );
  // On another site, or nothing given: no link, and still there.
  const away = {
    kind: "pull_request" as const,
    ref: "https://x.test/a/b/pull/1",
  };
  assert.equal(jobs({ ...asked, shown: away })[0]?.shown, null);
  assert.equal(jobs({ ...asked, shown: null })[0]?.shown, null);
  // An agent that isn't there any more has no page to lead to.
  assert.deepEqual(jobs({ ...asked, agent_id: 6 }), []);
});

void test("a job that's an issue, or was finished by what closed one, is one row (githost#1154)", () => {
  const issue = { repository_id: 7, number: 2, title: "Work 2" };
  const [byIssue, byPull, alone] = jobs(
    { ...asked, issue, shown: null },
    asked,
    {
      ...asked,
      set_at: 41,
      shown: { kind: "pull_request", ref: "ada/trip#10" },
    },
  );
  assert.ok(
    byIssue !== undefined && byPull !== undefined && alone !== undefined,
  );
  assert.equal(byIssue.title, "Work 2");
  const closed: Done = {
    ...one(3),
    pull: { href: "/ada/trip/pull/9", title: "Opening hours" },
  };
  assert.deepEqual(jobsBeside([byIssue, byPull, alone], [one(2), closed]), [
    alone,
  ]);
  // And that one row says who was asked, or nobody could tell that it was theirs (githost#1130).
  assert.deepEqual(
    askedBeside([one(1), one(2), closed], [byIssue, byPull, alone]).map(
      (d) => d.asked,
    ),
    [undefined, "ada/porter", "ada/porter"],
  );
  // Its issue is still open: only the job says that it's done.
  assert.deepEqual(jobsBeside([byIssue], [closed]), [byIssue]);
  // Newest first, whichever it is, and counted with the rest.
  const { done, doneLeft } = doneBeside(some(DONE_SHOWN), [alone], [], false);
  assert.equal(done[0], alone);
  assert.equal(doneLeft, 1);
});
