// When the branch a pull request comes from is deleted (merge-head-gone.ts; docs/api/pulls.md "When its branch is
// deleted"): it closes and says why, and reopens once the branch is back, where the branch is then.
import { describe, expect, it } from "vitest";
import * as ForksOps from "../src/forks/forks-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeQueueOps from "../src/merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../src/merge-queue/merge-queue-path.ts";
import {
  HEAD_GONE_PAGE,
  headGone,
  type Message,
} from "../src/merge/merge-head-gone.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  ALL_WRITE,
  OWNER,
  PERSON,
  T0,
  acting,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";

const HERE = 1001;
const FORK = 2002;
const owner = acting(OWNER, "admin");
const person = acting(PERSON, "write");

let commits = 0;
const commit = (): string => String((commits += 1)).padStart(40, "d");

const tipOf = (access: Repo.ContextAccess, name: string): string | undefined =>
  access.context.sql
    .exec<{ oid: string }>(
      "SELECT oid FROM refs WHERE name = ?",
      "refs/heads/" + name,
    )
    .toArray()[0]?.oid;

/** `name` goes to `to` (null: deleted), by the owner. */
function write(
  access: Repo.ContextAccess,
  name: string,
  to: string | null,
  now: number,
): void {
  const [done] = RefsOps.apply(
    access,
    [
      {
        name: "refs/heads/" + name,
        old: tipOf(access, name) ?? ZERO_OID,
        new: to ?? ZERO_OID,
        forced: false,
      },
    ],
    { act: owner.act, reason: "push", session: null },
    now,
    true,
  );
  expect(done?.ok).toBe(true);
}

/** The person's open pull request from `head` (a branch here, or of `repoId`) into `base`, each branch here made if it isn't there. */
function pull(
  access: Repo.ContextAccess,
  head: string,
  base = "main",
  repoId = HERE,
): number {
  const tip = (name: string): string => {
    if (tipOf(access, name) === undefined) write(access, name, commit(), T0);
    return tipOf(access, name) ?? "";
  };
  const { number } = PullsOps.openPull(
    access,
    person,
    {
      create: {
        title: head,
        head: {
          ref: head,
          oid: repoId === HERE ? tip(head) : commit(),
          repoId,
        },
        base: { ref: base, oid: tip(base), repoId: HERE },
      },
      mentions: [],
    },
    T0,
  );
  MergeOps.opened(access, number, base, T0);
  return number;
}

/** The queued steps that close a deleted branch's pull requests, taken off the queue. */
function steps(access: Repo.ContextAccess): Message[] {
  const { sql } = access.context;
  const found = sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'merge/head-gone'",
    )
    .toArray()
    .map((r) => JSON.parse(r.payload) as Message);
  sql.exec("DELETE FROM actor_queue WHERE type = 'merge/head-gone'");
  return found;
}

/** Runs every step waiting, until there are none; how many ran. */
async function closeAll(
  access: Repo.ContextAccess,
  now: number,
): Promise<number> {
  let ran = 0;
  for (let next = steps(access); next.length > 0; next = steps(access))
    for (const m of next) {
      await headGone(access, m, now);
      ran += 1;
    }
  return ran;
}

const stateOf = (access: Repo.ContextAccess, n: number) =>
  IssuesSql.selectRow(access.context.sql, n)?.state;

const timeline = (access: Repo.ContextAccess, n: number) =>
  access.context.sql
    .exec<{ by: number | null; data: string }>(
      "SELECT actor_id AS by, data FROM issue_events WHERE number = ? ORDER BY rowid",
      n,
    )
    .toArray()
    .map((e) => ({
      by: e.by,
      ...(JSON.parse(e.data) as { event: string; ref?: string }),
    }))
    .filter((e) => /head|closed|reopened/.test(e.event));

/** Reopened as PATCH /pulls/:n does, by its author. */
function reopen(access: Repo.ContextAccess, n: number, now: number): void {
  const e = PullsOps.editPull(
    access,
    person,
    { number: n, patch: { state: "open" }, mentions: [] },
    now,
  );
  MergeQueueOps.pullEdited(
    access,
    MergeQueuePath.domainPath,
    n,
    { state: "open" },
    e.base.ref,
    now,
  );
}

/** The same repository, with a fork whose branch is at `tip` (null: deleted; "gone": the fork is). */
function withFork(
  access: Repo.ContextAccess,
  tip: string | null,
): Repo.ContextAccess {
  const { context } = access;
  return {
    ...access,
    context: {
      ...context,
      ports: {
        ...context.ports,
        forks: {
          ...context.ports.forks,
          readers: (head, readers, ref) => {
            expect([head, ref]).toEqual([FORK, "fix"]);
            return Promise.resolve(
              tip === "gone"
                ? "gone"
                : { readers: readers.map((r) => r.accountId), tip },
            );
          },
          lend: (head, _base, _network, track) => {
            expect([head, track]).toEqual([FORK, "fix"]);
            return Promise.resolve(
              tip === "gone"
                ? "unreadable"
                : { keys: [], tip, tipBy: [owner.act] },
            );
          },
        },
      },
    },
  };
}

describe("a deleted branch's pull requests", () => {
  it("close as whoever deleted it, with auto-merge off, and leave others open", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const n = pull(access, "fix");
      const other = pull(access, "other");
      MergeSql.putAutoMerge(
        sql,
        n,
        {
          method: "merge",
          commitTitle: null,
          commitMessage: null,
          enabledBy: person.actor,
        },
        person.act,
        T0,
      );
      write(access, "fix", null, T0 + 1);
      expect(await closeAll(access, T0 + 2)).toBe(1);
      expect(stateOf(access, n)).toBe("closed");
      expect(timeline(access, n)).toEqual([
        { by: OWNER, event: "head_ref_deleted", ref: "fix" },
        {
          by: OWNER,
          event: "closed",
          stateReason: null,
          commitOid: null,
          pull: null,
        },
      ]);
      expect(MergeSql.selectAutoMerge(sql, n)).toBeNull();
      expect(MergeSql.selectOpenPage(sql, "main", 0, 9)).toEqual([other]);
      expect(stateOf(access, other)).toBe("open");
    });
  });

  it("close a page a step, however many bases they're into", async () => {
    await withCollab(async (access) => {
      const all = Array.from({ length: HEAD_GONE_PAGE * 2 + 1 }, (_, i) =>
        pull(access, "fix", "base-" + String(i)),
      );
      write(access, "fix", null, T0 + 1);
      expect(await closeAll(access, T0 + 2)).toBe(3);
      expect(all.map((n) => stateOf(access, n))).toEqual(
        all.map(() => "closed"),
      );
    });
  });

  it("stay open, at the new commit, when the branch is pushed again at once", async () => {
    await withCollab(async (access) => {
      const n = pull(access, "fix");
      write(access, "fix", null, T0 + 1);
      const again = commit();
      write(access, "fix", again, T0 + 2);
      await closeAll(access, T0 + 3);
      expect(stateOf(access, n)).toBe("open");
      expect(PullsSql.selectRow(access.context.sql, n)?.headOid).toBe(again);
    });
  });

  it("reopen only once the branch is back, and follow it to where it is", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const n = pull(access, "fix");
      const was = tipOf(access, "fix") ?? "";
      write(access, "fix", null, T0 + 1);
      await closeAll(access, T0 + 2);
      const waitsFor = () =>
        MergeOps.mergeBox(
          access,
          { acting: null, bypass: false, reviewers: ALL_WRITE },
          n,
        ).missing;
      expect(waitsFor()).toBe("fix");
      expect(thrown(() => reopen(access, n, T0 + 3))).toMatchObject({
        status: 422,
        message:
          "fix was deleted: restore it, or push it again, before reopening this pull request",
      });
      write(access, "fix", was, T0 + 4);
      expect(stateOf(access, n)).toBe("closed");
      expect(waitsFor()).toBeNull();
      reopen(access, n, T0 + 5);
      expect(PullsSql.selectRow(sql, n)?.headOid).toBe(was);

      write(access, "fix", null, T0 + 6);
      await closeAll(access, T0 + 7);
      const now = commit();
      write(access, "fix", now, T0 + 8);
      reopen(access, n, T0 + 9);
      expect(stateOf(access, n)).toBe("open");
      expect(PullsSql.selectRow(sql, n)?.headOid).toBe(now);
      expect(timeline(access, n).slice(-2)).toMatchObject([
        { by: PERSON, event: "reopened" },
        { by: OWNER, event: "head_ref_force_pushed" },
      ]);
    });
  });

  it("from a fork close when it says the branch is gone, and reopen once it's back", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      sql.exec(
        "INSERT INTO fork_network (network_id) SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM fork_network)",
      );
      const n = pull(access, "fix", "main", FORK);
      // A branch of that name here is another branch.
      write(access, "fix", commit(), T0);
      write(access, "fix", null, T0);
      expect(steps(access)).toEqual([]);
      const head = PullsSql.selectRow(sql, n)?.headOid ?? "";
      const deleted = () =>
        ForksOps.synchronized(access, {
          head: FORK,
          ref: "fix",
          before: head,
          after: ZERO_OID,
          forced: false,
          act: [owner.act],
        });
      expect(deleted()).toEqual({ open: 1 });
      // Back since, or the whole fork deleted: neither closes it.
      for (const tip of [head, "gone"]) {
        deleted();
        await closeAll(withFork(access, tip), T0 + 1);
        expect(stateOf(access, n)).toBe("open");
      }
      deleted();
      await closeAll(withFork(access, null), T0 + 2);
      expect(stateOf(access, n)).toBe("closed");
      expect(timeline(access, n)).toMatchObject([
        { by: OWNER, event: "head_ref_deleted", ref: "fix" },
        { by: OWNER, event: "closed" },
      ]);

      await expect(
        ForksOps.reopening(withFork(access, null).context, n),
      ).rejects.toMatchObject({ status: 422 });
      expect(
        await ForksOps.reopening(withFork(access, "gone").context, n),
      ).toBeUndefined();
      const now = commit();
      const moved = await ForksOps.reopening(withFork(access, now).context, n);
      expect(moved).toEqual({ tip: now, by: [owner.act] });
      reopen(access, n, T0 + 3);
      ForksOps.reopened(access.context, n, moved);
      expect(
        sql
          .exec<{ after: string }>(
            "SELECT json_extract(payload, '$.after') AS after FROM actor_queue WHERE type = 'forks/follow'",
          )
          .toArray(),
      ).toEqual([{ after: now }]);
    });
  });
});
