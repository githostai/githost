// Everything somebody asked for as one list over their owners, and what each row says (lib/asked-list.ts, githost#1169).
import assert from "node:assert/strict";
import { test } from "node:test";
import type * as Tenant from "@githost/repo/tenant";
import {
  asideWords,
  askedRow,
  asOne,
  byDayDone,
  oldestOf,
  type GoesOn,
  type OwnerPage,
  restOf,
  restText,
  type StillOn,
} from "../src/lib/asked-list.ts";
import { setZoneSource } from "../src/lib/format.ts";

type Own = Tenant.AskedFor.Own;
type Place = Tenant.AskedFor.Place;

const job = (id: number, at: number | null, over: Partial<Own> = {}): Own => ({
  place: { id, at },
  accountId: 9,
  setAt: 1_000,
  words: `Job ${String(id)}`,
  issue: null,
  ended: "done",
  claim: null,
  called: null,
  shown: null,
  said: null,
  ...over,
});

/** An owner's Tenant that has `all`, in its own order, and answers as asked. */
const pageFrom =
  (list: "open" | "done", all: readonly Own[], each: number) =>
  ({ ownerId, from }: GoesOn): OwnerPage => {
    const order = (p: Place): [number, number] => [
      list === "open" ? 0 : (p.at ?? -1),
      p.id,
    ];
    const after = all.filter((j) => {
      if (from === undefined) return true;
      const [a, i] = order(j.place);
      const [b, k] = order(from);
      return a < b || (a === b && i < k);
    });
    const jobs = after.slice(0, each);
    const last = jobs.at(-1);
    return {
      ownerId,
      from,
      page: {
        // One the reader may no longer read isn't told of, and its place still passes.
        jobs: jobs.filter((j) => j.words !== "Shut"),
        next: after.length > each && last !== undefined ? last.place : null,
      },
    };
  };

/** Every page, as somebody pressing Older until it's gone reads them, by addresses. */
function allOf(
  list: "open" | "done",
  owners: ReadonlyMap<number, readonly Own[]>,
  each: number,
  most: number,
): readonly string[] {
  let rest: readonly GoesOn[] = [...owners.keys()].map((ownerId) => ({
    ownerId,
    from: undefined,
  }));
  const seen: string[] = [];
  for (let pages = 0; rest.length > 0; pages++) {
    assert.ok(pages < 200, "it ends");
    const one = asOne(
      list,
      rest.map((r) => pageFrom(list, owners.get(r.ownerId) ?? [], each)(r)),
      most,
    );
    seen.push(...one.jobs.map((j) => j.words));
    const next = one.rest.length === 0 ? [] : restOf(restText(one.rest));
    assert.ok(next !== undefined, restText(one.rest));
    rest = next;
  }
  return seen;
}

void test("page after page, everything is there once, the latest first, whoever's agents they asked", () => {
  const done = new Map<number, readonly Own[]>([
    [
      7,
      [
        job(12, 90),
        job(11, 90),
        job(10, 60, { words: "Shut" }),
        job(9, 50),
        job(8, 20),
        job(3, null),
        job(2, null),
      ],
    ],
    [8, [job(32, 90), job(31, 70), job(30, 50), job(21, null)]],
    [9, []],
  ]);
  const open = new Map<number, readonly Own[]>([
    [7, [job(50, 5), job(40, 4), job(30, 3)]],
    [8, [job(60, 6), job(45, 4), job(29, 2), job(28, 2)]],
  ]);
  for (const each of [1, 2, 3, 50])
    for (const most of [1, 2, 50]) {
      const all = allOf("done", done, each, most);
      assert.equal(all.length, 10, `${String(each)} ${String(most)}`);
      assert.equal(new Set(all).size, 10);
      assert.deepEqual(
        all.slice(0, 3).toSorted(),
        ["Job 11", "Job 12", "Job 32"],
        "those done last",
      );
      assert.equal(all[3], "Job 31");
      assert.equal(all[6], "Job 8");
      assert.deepEqual(all.slice(7).toSorted(), ["Job 2", "Job 21", "Job 3"]);
      assert.deepEqual(
        allOf("open", open, each, most),
        [60, 50, 45, 40, 30, 29, 28].map((n) => `Job ${String(n)}`),
      );
    }
});

void test("an owner that couldn't be read is asked again by the next page, from where it was", () => {
  const at = { id: 12, at: 90 };
  const some = pageFrom("done", [job(32, 90)], 5);
  const one = asOne(
    "done",
    [
      some({ ownerId: 8, from: undefined }),
      { ownerId: 7, from: at, page: null },
      { ownerId: 9, from: undefined, page: null },
    ],
    50,
  );
  assert.deepEqual(
    one.jobs.map((j) => j.words),
    ["Job 32"],
  );
  assert.deepEqual(one.rest, [
    { ownerId: 7, from: at },
    { ownerId: 9, from: undefined },
  ]);
});

void test("an owner that answered, with nothing shown yet, isn't asked as for the first time", () => {
  const each = pageFrom("open", [job(60, 6), job(50, 5)], 5);
  const none = pageFrom("open", [job(40, 4)], 5);
  const { rest } = asOne(
    "open",
    [
      each({ ownerId: 7, from: undefined }),
      none({ ownerId: 8, from: undefined }),
    ],
    2,
  );
  // With a place, its starts that wait don't come again; and the place is before all it has.
  const [its] = restOf(restText(rest)) ?? [];
  assert.equal(its?.ownerId, 8);
  assert.ok(its.from !== undefined);
  assert.deepEqual(
    none(its).page?.jobs.map((j) => j.words),
    ["Job 40"],
  );
});

void test("what the reader put aside doesn't push what they forgot to a later page", () => {
  const aside = [9, 8, 7, 6].map((n) =>
    job(n, 1, { byYou: true, aside: true }),
  );
  const all = [...aside, job(5, 1), job(4, 1), job(3, 1)];
  const one = asOne(
    "open",
    [pageFrom("open", all, 50)({ ownerId: 7, from: undefined })],
    2,
  );
  assert.equal(one.jobs.length, 6);
  assert.deepEqual(one.rest, [{ ownerId: 7, from: { id: 4, at: 1 } }]);
});

void test("an address that names no place is none", () => {
  for (const text of ["", "x", "7.", "7.1", "7.1.2.3", "7,", "-7", "7.1.x"])
    assert.equal(restOf(text), undefined, text);
  assert.deepEqual(restOf("7.12.-,8"), [
    { ownerId: 7, from: { id: 12, at: null } },
    { ownerId: 8, from: undefined },
  ]);
});

void test("a row says what came of it, as Home does", () => {
  const says = (over: Partial<Own>, its?: StillOn) =>
    askedRow(job(1, 1, over), "mara/tides", its, 5, "https://githost.ai");
  assert.equal(says({})?.says, "Done");
  assert.equal(
    says({ ended: "replaced", byYou: true, aside: true })?.says,
    "You gave the agent another job",
  );
  // Ended with nobody known to have ended it, it's no news of something gone wrong.
  for (const [over, words] of [
    [{ ended: "retired" }, "The agent has retired"],
    [
      { ended: "retired", claim: { at: 3, evidence: [] } },
      "The agent said it was done, and retired",
    ],
    [{ ended: "taken-away" }, "The job was taken back"],
    [{ ended: null }, "The agent's access was revoked"],
  ] as const) {
    const row = says({ ...over, aside: true });
    assert.deepEqual([row?.came, row?.says], ["aside", words]);
  }
  assert.equal(
    says({ ended: "replaced" })?.says,
    "Not done: the agent was given another job",
  );
  assert.equal(
    says({ ended: "retired", claim: { at: 3, evidence: [] } })?.says,
    "The agent said it was done, and retired",
  );
  const nothing = {
    since: 2_000,
    need: null,
    cause: null,
    until: null,
    waits: null,
    teamWorks: null,
    unread: false,
  };
  const on = (over: Partial<StillOn>): StillOn => ({
    stands: { ...nothing, is: "working", who: null },
    saysDone: false,
    said: null,
    question: null,
    ...over,
  });
  for (const [teamWorks, words] of [
    [true, "Stopped for now, while agents it started work"],
    [false, "Stopped, and waits for you to check"],
  ] as const)
    assert.equal(
      says(
        { ended: null },
        on({ stands: { ...nothing, is: "goal-not-done", who: 5, teamWorks } }),
      )?.says,
      words,
    );
  assert.equal(
    says({ ended: null }, on({ stands: { ...nothing, is: "asking", who: 5 } }))
      ?.says,
    "Asks you something",
  );
  assert.equal(
    says(
      { ended: null },
      on({
        stands: { ...nothing, is: "asking", who: 5 },
        question: "What does a place cost?",
      }),
    )?.words,
    "What does a place cost?",
  );
  // At work on something else since it said so, it still waits for the reader's word, as Home says.
  assert.equal(
    says({ ended: null }, on({ saysDone: true }))?.says,
    "Ready for you to check",
  );
  const now = on({ said: { text: "Nine of 14 boats.", at: 1_500 } });
  assert.equal(says({ ended: null }, now)?.words, "Nine of 14 boats.");
  // Said before it was asked, it's of another job.
  assert.equal(says({ ended: null, setAt: 1_600 }, now)?.words, null);
  const unread = {
    ...nothing,
    is: "working",
    who: null,
    unread: true,
  } as const;
  assert.equal(
    says(
      { ended: null },
      on({ stands: unread, said: { text: "Other work.", at: 1_500 } }),
    )?.words,
    null,
  );
  assert.equal(
    says({ ended: null }, on({ stands: unread }))?.says,
    "Hasn't begun on it",
  );
  assert.equal(says({ ended: null })?.says, "Not done yet");
  // The issue's title for a job that's only an issue, and what the agent said of it.
  const row = says({
    issue: { repoId: 1, number: 2, title: "Tides by harbor" },
    said: { at: 4, text: "The tides are on the page." },
    shown: { kind: "pull_request", ref: "mara/shop#9" },
  });
  assert.equal(row?.title, "Tides by harbor");
  assert.equal(row.words, "The tides are on the page.");
  assert.deepEqual(row.work, { repo: "mara/shop", pull: 9 });
  assert.equal(askedRow(job(1, 1), undefined, undefined, 5, ""), undefined);
});

void test("what's done is under the day it was done, and what nobody knows the day of comes last", () => {
  const now = Date.parse("2026-12-28T18:00:00Z");
  const row = askedRow(job(1, 1), "mara/tides", undefined, 5, "");
  assert.ok(row !== undefined);
  const done = [
    now - 3_600_000,
    now - 2 * 3_600_000,
    now - 86_400_000,
    null,
  ].map((at) => ({ row, at }));
  setZoneSource(() => "America/Los_Angeles");
  assert.deepEqual(
    byDayDone(done, now).map((d) => [d.day, d.asked.length]),
    [
      ["Today", 2],
      ["Yesterday", 1],
      ["Before githost kept the day", 1],
    ],
  );
  setZoneSource(() => undefined);
  assert.deepEqual(
    byDayDone(done, now).map((d) => [d.day, d.asked.length]),
    [[null, 4]],
  );
});

void test("the fold and the heading say what's so of all of them", () => {
  const row = (over: Partial<Own>) => {
    const r = askedRow(job(1, 1, over), "mara/tides", undefined, 5, "");
    assert.ok(r !== undefined);
    return r;
  };
  const mine = row({ ended: "replaced", byYou: true, aside: true });
  const nobodys = row({ ended: "retired", aside: true });
  assert.equal(asideWords([mine]), "You put aside 1 thing");
  assert.equal(asideWords([mine, nobodys]), "2 more ended without being done");
  const day = 86_400_000;
  const now = 1_000 + 3 * day;
  assert.match(oldestOf([mine], now), /^, the oldest asked 3\sdays ago$/);
  assert.equal(oldestOf([mine], 1_000 + day / 2), "");
});
