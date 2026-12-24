// A pull whose head the base already holds is merged, as GitHub marks it, by whoever's push made it
// so (a fast-forward of the base, a merge made elsewhere, land.ts, or the head force-pushed into the
// base's history): merge/compute's check counts no commit to carry, and the pull is recorded merged
// by that push's pusher, at its time, at the tip the engine read.
import { actOf } from "./fixtures/acts.ts";
import { AGENT_IDS } from "@githost/directory/read";
import { describe, expect, it } from "vitest";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Refs from "../src/refs/refs.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OWNER,
  PERSON,
  T0,
  acting,
  toldOf,
  withCollab,
} from "./fixtures/collab-world.ts";

const A = "a".repeat(40);
const H1 = "1".repeat(40);
const H2 = "2".repeat(40);

const landed: Refs.Write = {
  act: actOf(PERSON),
  reason: "push",
  session: null,
};

const clean = {
  state: "clean" as const,
  reason: null,
  conflicts: [],
  conflictCount: 0,
};

/** Main at `base` and `topic` at H1, with an open pull from topic onto main by AGENT, `opened` then. */
function world(
  access: Repo.ContextAccess,
  base = A,
  opened = T0,
  author: Repo.AccountId = AGENT,
): number {
  const { sql } = access.context;
  if (RefsSql.select(sql, "refs/heads/main") === undefined)
    sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
  sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/topic', ?)", H1);
  return PullsOps.openPull(
    access,
    acting(author, "write", OWNER),
    {
      create: {
        title: "Topic",
        head: { ref: "topic", oid: H1, repoId: 1001 },
        base: { ref: "main", oid: base, repoId: 1001 },
      },
      mentions: [],
    },
    opened,
  ).number;
}

/** `by` pushes `ref` from `old` to `to` themselves. */
function pushRef(
  access: Repo.ContextAccess,
  ref: string,
  old: string,
  to: string,
  now: number,
  by = PERSON,
  reason: Refs.Write["reason"] = "push",
): void {
  access.context.storage.transactionSync(() => {
    const [r] = RefsOps.apply(
      access,
      [{ name: ref, old, new: to, forced: by !== PERSON }],
      { ...landed, act: actOf(by), reason },
      now,
      true,
    );
    expect(r?.ok).toBe(true);
  });
}

/** PERSON pushes main from A to `to` themselves. */
function pushMain(access: Repo.ContextAccess, to: string, now: number): void {
  pushRef(access, "refs/heads/main", A, to, now);
}

const none = { commits: 0, files: 0, additions: 0, deletions: 0 };

const check = (head: string, tip: string) => ({
  head,
  tip,
  methods: { merge: clean, squash: clean, rebase: clean },
  owners: null,
  at: T0 + 10,
});

describe("a pull merged by a push to its base", () => {
  it("is merged by whoever pushed the base, at that push's time and tip, once the check counts nothing to carry", async () => {
    await withCollab(async (access) => {
      const n = world(access);
      pushMain(access, H1, T0 + 5);
      expect(MergeOps.recordCheck(access, n, check(H1, H1), none)).toBe(true);
      const { sql } = access.context;
      expect(IssuesSql.selectRow(sql, n)?.state).toBe("closed");
      const pull = PullsSql.selectRow(sql, n);
      // The push's time, not the compute's (T0 + 10).
      expect(pull?.mergedAt).toBe(T0 + 5);
      expect(pull?.mergedById).toBe(PERSON);
      expect(pull?.mergedOid).toBe(H1);
      // Nobody merged it here (#536).
      expect(pull?.mergeMethod).toBe("push");
      // Again (a second compute): nothing more, it's merged once.
      MergeOps.recordCheck(access, n, { ...check(H1, H1), at: T0 + 20 }, none);
      expect(PullsSql.selectRow(sql, n)?.mergedAt).toBe(T0 + 5);
    });
  });

  it("keeps the size it merged with, not the zeros counted once the base holds it (#68)", async () => {
    await withCollab(async (access) => {
      const n = world(access);
      const size = { commits: 2, files: 3, additions: 40, deletions: 5 };
      MergeOps.recordCheck(access, n, check(H1, A), size);
      pushMain(access, H1, T0 + 5);
      MergeOps.recordCheck(access, n, check(H1, H1), none);
      const { sql } = access.context;
      const sized = () => {
        const p = PullsSql.selectRow(sql, n);
        return [p?.commits, p?.changedFiles, p?.additions, p?.deletions];
      };
      expect(PullsSql.selectRow(sql, n)?.mergedAt).toBe(T0 + 5);
      expect(sized()).toEqual([2, 3, 40, 5]);
      // A later compute of the merged pull counts nothing either: the size stays.
      MergeOps.recordCheck(access, n, { ...check(H1, H1), at: T0 + 20 }, none);
      expect(sized()).toEqual([2, 3, 40, 5]);
    });
  });

  it("is merged by whichever push came last, the base's or the head's", async () => {
    for (const headLast of [false, true])
      await withCollab(async (access) => {
        const n = world(access);
        const { sql } = access.context;
        const moveHead = () => {
          pushRef(
            access,
            "refs/heads/topic",
            H1,
            H2,
            T0 + (headLast ? 7 : 3),
            OWNER,
          );
          PullsSql.update(sql, { number: n, headOid: H2 });
        };
        if (!headLast) moveHead();
        pushMain(access, H2, T0 + 5);
        if (headLast) moveHead();
        expect(MergeOps.recordCheck(access, n, check(H2, H2), none)).toBe(true);
        const pull = PullsSql.selectRow(sql, n);
        expect(
          { by: pull?.mergedById, at: pull?.mergedAt, how: pull?.mergeMethod },
          JSON.stringify({ headLast }),
        ).toEqual(
          headLast
            ? { by: OWNER, at: T0 + 7, how: "merge" }
            : { by: PERSON, at: T0 + 5, how: "push" },
        );
      });
  });

  it("says it was pushed when a push brought it, skipping a rule or not, and not when another pull's merge did (#536)", async () => {
    for (const [reason, how] of [
      ["push", "push"],
      ["bypass", "push"],
      ["merge", "merge"],
      ["queue", "merge"],
    ] as const)
      await withCollab(async (access) => {
        const n = world(access);
        pushRef(access, "refs/heads/main", A, H1, T0 + 5, PERSON, reason);
        expect(MergeOps.recordCheck(access, n, check(H1, H1), none)).toBe(true);
        expect(
          PullsSql.selectRow(access.context.sql, n)?.mergeMethod,
          reason,
        ).toBe(how);
      });
  });

  it("tells the agent that opened it merged only when somebody pushed it there, and landed when another pull's merge brought it (githost#1038)", async () => {
    const BOT = AGENT_IDS + 7;
    for (const [reason, what] of [
      ["push", "merged"],
      ["bypass", "merged"],
      ["merge", "landed"],
      ["queue", "landed"],
    ] as const)
      await withCollab(async (access) => {
        const n = world(access, A, T0, BOT);
        pushRef(access, "refs/heads/main", A, H1, T0 + 5, PERSON, reason);
        MergeOps.recordCheck(access, n, check(H1, H1), none);
        expect(toldOf(access), reason).toMatchObject([
          { what, agentId: BOT, by: PERSON, number: n, at: T0 + 5 },
        ]);
      });
  });

  it("says it was pushed when one push moved the base and then the head (#536)", async () => {
    await withCollab(async (access) => {
      const n = world(access);
      const { sql, storage } = access.context;
      storage.transactionSync(() => {
        RefsOps.apply(
          access,
          [
            { name: "refs/heads/main", old: A, new: H2, forced: false },
            { name: "refs/heads/topic", old: H1, new: H2, forced: false },
          ],
          landed,
          T0 + 5,
          true,
        );
      });
      PullsSql.update(sql, { number: n, headOid: H2 });
      expect(MergeOps.recordCheck(access, n, check(H2, H2), none)).toBe(true);
      expect(PullsSql.selectRow(sql, n)?.mergeMethod).toBe("push");
    });
  });

  it("is merged as the commit that brought the head, not the tip the push moved the base on to (#536)", async () => {
    await withCollab(async (access) => {
      const n = world(access);
      const M = "e".repeat(40);
      pushMain(access, H2, T0 + 5);
      expect(MergeOps.recordCheck(access, n, check(H1, H2), none, M)).toBe(
        true,
      );
      const pull = PullsSql.selectRow(access.context.sql, n);
      expect([pull?.mergedOid, pull?.mergeMethod]).toEqual([M, "push"]);
    });
  });

  it("stays open when it was opened already reachable: no push since made it so", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      sql.exec("INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)", A);
      // Main moves past topic's commit before the pull is opened (head H1 behind base H2).
      pushMain(access, H2, T0);
      const n = world(access, H2, T0 + 1);
      expect(MergeOps.recordCheck(access, n, check(H1, H2), none)).toBe(true);
      expect(IssuesSql.selectRow(sql, n)?.state).toBe("open");
      expect(PullsSql.selectRow(sql, n)?.mergedAt).toBeNull();
    });
  });

  it("stays open while the head has a commit the base doesn't, or the base moved since the check", async () => {
    await withCollab(async (access) => {
      const n = world(access);
      const { sql } = access.context;
      const ahead = { commits: 1, files: 1, additions: 1, deletions: 0 };
      expect(MergeOps.recordCheck(access, n, check(H1, A), ahead)).toBe(true);
      expect(IssuesSql.selectRow(sql, n)?.state).toBe("open");
      // A check for a tip the base has moved from: ignored, its own compute is queued.
      pushMain(access, H1, T0 + 5);
      expect(MergeOps.recordCheck(access, n, check(H1, A), none)).toBe(false);
      expect(IssuesSql.selectRow(sql, n)?.state).toBe("open");
      expect(PullsSql.selectRow(sql, n)?.mergedAt).toBeNull();
    });
  });
});
