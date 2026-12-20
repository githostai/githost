// When a pull request's base branch is deleted (merge-base-gone.ts; docs/api/pulls.md "When its base is
// deleted"): it moves to where that branch merged, or it closes, and its timeline and its people are told.
import { describe, expect, it } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as MergeOps from "../src/merge/merge-ops.ts";
import { GONE_PAGE } from "../src/merge/merge-base-gone.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import { walkStep } from "../src/merge/merge-walk.ts";
import * as NotifyRecord from "../src/notify/notify-record.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import { ZERO_OID } from "../src/refs/refs.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OWNER,
  PERSON,
  T0,
  acting,
  queued,
  thrown,
  withCollab,
} from "./fixtures/collab-world.ts";

const owner = acting(OWNER, "admin");
const person = acting(PERSON, "write");
const agent = acting(AGENT, "write", OWNER);

let commits = 0;
const commit = (): string => String((commits += 1)).padStart(40, "c");

/** `name` goes to `to` (null: deleted), by the owner. */
function write(
  access: Repo.ContextAccess,
  name: string,
  to: string | null,
  now: number,
): void {
  const ref = "refs/heads/" + name;
  const old =
    access.context.sql
      .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", ref)
      .toArray()[0]?.oid ?? ZERO_OID;
  const [done] = RefsOps.apply(
    access,
    [{ name: ref, old, new: to ?? ZERO_OID, forced: false }],
    { act: owner.act, reason: "push", session: null },
    now,
    true,
  );
  if (done?.ok !== true)
    throw new Error("not written: " + JSON.stringify(done));
}

/** The person's open pull request from a new branch `head` into `base`, each branch made if it isn't there. */
function pull(access: Repo.ContextAccess, head: string, base: string): number {
  const { sql } = access.context;
  const tip = (name: string): string => {
    const at = sql
      .exec<{ oid: string }>(
        "SELECT oid FROM refs WHERE name = ?",
        "refs/heads/" + name,
      )
      .toArray()[0]?.oid;
    if (at !== undefined) return at;
    const oid = commit();
    write(access, name, oid, T0);
    return oid;
  };
  const { number } = PullsOps.openPull(
    access,
    person,
    {
      create: {
        title: head,
        head: { ref: head, oid: tip(head), repoId: 1001 },
        base: { ref: base, oid: tip(base), repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  );
  MergeOps.opened(access, number, base, T0);
  return number;
}

function merge(access: Repo.ContextAccess, number: number, now: number): void {
  PullsOps.recordMerged(
    access,
    owner,
    number,
    { at: now, by: owner.actor, oid: commit(), method: "merge" },
    null,
  );
  MergeOps.merged(access, number);
}

/** How pull `number` stands, and what its timeline says of its base and its closing. */
function stands(access: Repo.ContextAccess, number: number) {
  const { sql } = access.context;
  return {
    base: PullsSql.selectRow(sql, number)?.baseRef,
    state: IssuesSql.selectRow(sql, number)?.state,
    timeline: sql
      .exec<{ by: number | null; data: string }>(
        "SELECT actor_id AS by, data FROM issue_events WHERE number = ? ORDER BY rowid",
        number,
      )
      .toArray()
      .map((e) => ({
        by: e.by,
        ...(JSON.parse(e.data) as { event: string }),
      }))
      .filter((e) => /base|closed/.test(e.event)),
  };
}

const isWaiting = (access: Repo.ContextAccess): boolean =>
  queued(access).some((m) => m.type === "merge/base");

/** Who the events after `seq` notify of pull `number`, and what changed. */
function told(access: Repo.ContextAccess, seq: number) {
  return EventsSql.selectAfter(access.context.sql, seq, 100).flatMap(
    (event) => {
      const out: unknown[] = [];
      NotifyRecord.record(access.context, event, {
        put: (dest, item) => {
          if (item.type === "inbox/delivery" && !item.delivery.look)
            out.push([event.type, dest, item.delivery.state?.now]);
        },
      });
      return out;
    },
  );
}

describe("a deleted base's pull requests", () => {
  it("close, as whoever deleted it, and leave one into another branch open", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const n = pull(access, "fix", "gone");
      const other = pull(access, "other", "main");
      MergeSql.putAutoMerge(
        sql,
        n,
        {
          method: "merge",
          commitTitle: null,
          commitMessage: null,
          enabledBy: agent.actor,
        },
        agent.act,
        T0,
      );
      const seq = EventsSql.lastSeq(sql);
      write(access, "gone", null, T0 + 1);
      expect(isWaiting(access)).toBe(true);
      await walkStep(access, "gone", T0 + 2);
      expect(stands(access, n)).toEqual({
        base: "gone",
        state: "closed",
        timeline: [
          { by: OWNER, event: "base_ref_deleted", ref: "gone" },
          {
            by: OWNER,
            event: "closed",
            stateReason: null,
            commitOid: null,
            pull: null,
          },
        ],
      });
      expect(stands(access, other)).toMatchObject({
        base: "main",
        state: "open",
        timeline: [],
      });
      expect(MergeSql.selectAutoMerge(sql, n)).toBeNull();
      expect(MergeSql.selectOpenPage(sql, "gone", 0, 9)).toEqual([]);
      expect(MergeSql.selectWalk(sql, "gone")).toBeUndefined();
      expect(told(access, seq)).toContainEqual([
        "pulls.closed",
        "inbox:" + String(PERSON),
        { state: "closed" },
      ]);
      // Back again, the branch reopens nothing; reopening it by hand waits for the branch.
      const reopen = () =>
        PullsOps.editPull(
          access,
          person,
          { number: n, patch: { state: "open" }, mentions: [] },
          T0 + 4,
        );
      expect(thrown(reopen).message).toBe(
        "gone was deleted: push it again before reopening this pull request",
      );
      write(access, "gone", commit(), T0 + 3);
      expect(stands(access, n).state).toBe("closed");
      reopen();
      expect(stands(access, n).state).toBe("open");
    });
  });

  it("move to where the branch merged, with approvals dismissed and auto-merge off", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const below = pull(access, "first", "main");
      const n = pull(access, "second", "first");
      PullsOps.submitReview(access, owner, n, { event: "APPROVE" }, T0 + 1);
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
      merge(access, below, T0 + 2);
      const seq = EventsSql.lastSeq(sql);
      write(access, "first", null, T0 + 3);
      await walkStep(access, "first", T0 + 4);
      expect(stands(access, n)).toEqual({
        base: "main",
        state: "open",
        timeline: [
          {
            by: OWNER,
            event: "automatic_base_change_succeeded",
            from: "first",
            to: "main",
            pull: below,
          },
        ],
      });
      expect(PullsSql.selectRow(sql, n)?.decision).toBe("none");
      expect(MergeSql.selectAutoMerge(sql, n)).toBeNull();
      expect(MergeSql.selectOpenPage(sql, "main", 0, 9)).toEqual([n]);
      expect(told(access, seq)).toContainEqual([
        "pulls.base_changed",
        "inbox:" + String(PERSON),
        { base: "main" },
      ]);
    });
  });

  it("follow branches merged and deleted one after another, to one that's still here", async () => {
    await withCollab(async (access) => {
      const first = pull(access, "first", "main");
      const second = pull(access, "second", "first");
      const n = pull(access, "third", "second");
      merge(access, second, T0 + 1);
      merge(access, first, T0 + 2);
      write(access, "first", null, T0 + 3);
      write(access, "second", null, T0 + 3);
      await walkStep(access, "second", T0 + 4);
      expect(stands(access, n)).toMatchObject({
        base: "main",
        state: "open",
        timeline: [{ from: "second", to: "main", pull: second }],
      });
    });
  });

  it("close when the branch's pull request wasn't merged, or the same change is already open there", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      pull(access, "unmerged", "main");
      const lost = pull(access, "on-unmerged", "unmerged");
      write(access, "unmerged", null, T0 + 1);
      await walkStep(access, "unmerged", T0 + 2);
      expect(stands(access, lost).state).toBe("closed");

      const below = pull(access, "first", "main");
      const twice = pull(access, "second", "first");
      const already = pull(access, "second", "main");
      merge(access, below, T0 + 3);
      write(access, "first", null, T0 + 4);
      await walkStep(access, "first", T0 + 5);
      expect(stands(access, twice)).toMatchObject({
        base: "first",
        state: "closed",
      });
      expect(stands(access, already).state).toBe("open");
      expect(MergeSql.selectOpenPage(sql, "first", 0, 9)).toEqual([]);
    });
  });

  it("close when the branch, or one it merged into, was pushed to after its merge", async () => {
    await withCollab(async (access) => {
      const develop = pull(access, "develop", "main");
      const n = pull(access, "fix", "develop");
      merge(access, develop, T0 + 1);
      write(access, "develop", commit(), T0 + 2);
      write(access, "develop", null, T0 + 3);
      await walkStep(access, "develop", T0 + 4);
      expect(stands(access, n)).toMatchObject({
        base: "develop",
        state: "closed",
      });

      const first = pull(access, "first", "main");
      const second = pull(access, "second", "first");
      const third = pull(access, "third", "second");
      merge(access, first, T0 + 5);
      merge(access, second, T0 + 6);
      write(access, "first", commit(), T0 + 7);
      write(access, "first", null, T0 + 8);
      write(access, "second", null, T0 + 8);
      await walkStep(access, "second", T0 + 9);
      expect(stands(access, third)).toMatchObject({
        base: "second",
        state: "closed",
      });
    });
  });

  it("go a page at a time, and one whose branch is back before its turn stays open", async () => {
    await withCollab(async (access) => {
      const all = Array.from({ length: GONE_PAGE + 2 }, (_, i) =>
        pull(access, "b" + String(i), "gone"),
      );
      const open = () => all.filter((n) => stands(access, n).state === "open");
      write(access, "gone", null, T0 + 1);
      access.context.sql.exec("DELETE FROM actor_queue");
      await walkStep(access, "gone", T0 + 2);
      expect(open()).toEqual(all.slice(GONE_PAGE));
      expect(isWaiting(access)).toBe(true);
      write(access, "gone", commit(), T0 + 3);
      await walkStep(access, "gone", T0 + 4);
      expect(open()).toEqual(all.slice(GONE_PAGE));
      write(access, "gone", null, T0 + 5);
      await walkStep(access, "gone", T0 + 6);
      expect(open()).toEqual([]);
    });
  });

  it("don't say they merge cleanly into a branch that's gone", async () => {
    await withCollab((access) => {
      const n = pull(access, "fix", "gone");
      const asRead = () =>
        MergeOps.pullVal(access, {
          ...PullsOps.mustPull(access, n),
          mergeable: "clean",
        }).mergeable;
      expect(asRead()).toBe("clean");
      write(access, "gone", null, T0 + 1);
      expect(asRead()).toBe("unknown");
    });
  });
});
