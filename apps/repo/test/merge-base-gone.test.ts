// When a pull request's base branch is deleted (merge-base-gone.ts; docs/api/pulls.md "When its base is
// deleted"): it moves to where that branch merged, or it closes, and its timeline and its people are told.
import type { CodeActions } from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import type * as Engine from "../src/repo/engine-port.ts";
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
import * as RefsSql from "../src/refs/refs-sql.ts";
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
import { noEngine } from "./fixtures/engine-fake.ts";

const owner = acting(OWNER, "admin");
const person = acting(PERSON, "write");
const agent = acting(AGENT, "write", OWNER);

/** `access` whose engine says of each pair asked whether it's the same change, and what it's asked. */
function comparing(
  access: Repo.ContextAccess,
  answer: () => (boolean | null)[] | "refused" | "down",
) {
  const asked: Engine.Params[] = [];
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(
      _granted: unknown,
      action: string,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      expect(action).toBe("same-change");
      asked.push(params);
      const same = answer();
      if (same === "down") return Promise.reject(new Error("no engine"));
      const said: Engine.Answer<CodeActions["same-change"]["answer"]> =
        same === "refused"
          ? { ok: false, status: 404, message: "gone" }
          : { ok: true, value: { same } };
      return Promise.resolve(said as Engine.Answer<T>);
    },
  };
  const { context } = access;
  return {
    asked,
    access: {
      ...access,
      context: { ...context, ports: { ...context.ports, engine } },
    },
  };
}

const tipOf = (access: Repo.ContextAccess, name: string): string | undefined =>
  RefsSql.select(access.context.sql, "refs/heads/" + name)?.oid;

/** A stack whose bottom has merged and been deleted: `n` above it, approved by the owner, set to merge by its author. */
function stack(access: Repo.ContextAccess) {
  const { sql } = access.context;
  const below = pull(access, "first", "main");
  const n = pull(access, "second", "first");
  const read = tipOf(access, "first");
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
    T0 + 1,
  );
  return {
    n,
    read,
    land: () => {
      merge(access, below, T0 + 5);
      write(access, "first", null, T0 + 6);
    },
  };
}

/** What became of pull `n`'s approval and auto-merge, and what its timeline says of the approvals. */
const became = (access: Repo.ContextAccess, n: number) => ({
  base: PullsSql.selectRow(access.context.sql, n)?.baseRef,
  decision: PullsSql.selectRow(access.context.sql, n)?.decision,
  auto: MergeSql.selectAutoMerge(access.context.sql, n) !== null,
  said: stands(access, n).timeline.map((e) =>
    "approvals" in e ? e.approvals : undefined,
  ),
});
const KEPT = {
  base: "main",
  decision: "approved",
  auto: true,
  said: ["kept"],
};
const dropped = (why: string) => ({
  base: "main",
  decision: "none",
  auto: false,
  said: [why],
});

let commits = 0;
const commit = (): string => String((commits += 1)).padStart(40, "c");

/** `name` goes to `to` (null: deleted), by the owner. */
function write(
  access: Repo.ContextAccess,
  name: string,
  to: string | null,
  now: number,
  forced = false,
): void {
  const ref = "refs/heads/" + name;
  const old =
    access.context.sql
      .exec<{ oid: string }>("SELECT oid FROM refs WHERE name = ?", ref)
      .toArray()[0]?.oid ?? ZERO_OID;
  const [done] = RefsOps.apply(
    access,
    [{ name: ref, old, new: to ?? ZERO_OID, forced }],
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

  it("move to where the branch merged, with approvals dismissed and auto-merge off when it's another change there", async () => {
    await withCollab(async (world) => {
      const { access } = comparing(world, () => [false]);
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
            approvals: "different",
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

describe("a stack's pull request, as the one below it merges", () => {
  it("keeps its approval and auto-merge when it's the same change there, compared from the branch as it was read", async () => {
    await withCollab(async (world) => {
      const { access, asked } = comparing(world, () => [true]);
      const { n, read, land } = stack(access);
      // Pushed to since it was read: what's compared is what was read.
      write(access, "first", commit(), T0 + 2);
      land();
      await walkStep(access, "first", T0 + 7);
      expect(became(access, n)).toEqual(KEPT);
      const head = tipOf(access, "second");
      expect(asked).toEqual([
        { to: tipOf(access, "main"), pairs: [{ from: read, head }] },
      ]);
    });
  });

  it("loses them when that can't be told, and says so", async () => {
    for (const answer of [[null], "refused"] as const)
      await withCollab(async (world) => {
        const { access } = comparing(world, () =>
          answer === "refused" ? answer : [...answer],
        );
        const { n, land } = stack(access);
        land();
        await walkStep(access, "first", T0 + 7);
        expect(became(access, n)).toEqual(dropped("unknown"));
        // It's read again by whoever's approval went, and its author has nothing to answer.
        const waits = PullsSql.selectRow(access.context.sql, n)?.waitingOn;
        expect(JSON.parse(waits ?? "null")).toEqual({
          kind: "reviewers",
          accounts: [OWNER],
        });
      });
  });

  it("has to be the same from each place it was read, and one more it isn't loses them", async () => {
    await withCollab(async (world) => {
      const { access, asked } = comparing(world, () => [true, false]);
      const { n, land } = stack(access);
      write(access, "first", commit(), T0 + 2);
      PullsOps.submitReview(access, agent, n, { event: "APPROVE" }, T0 + 3);
      land();
      await walkStep(access, "first", T0 + 7);
      expect(asked[0]?.pairs).toHaveLength(2);
      expect(became(access, n)).toEqual(dropped("different"));
    });
  });

  it("is compared too from where the branch was rewound from under whoever was reading, and not from where it only grew", async () => {
    await withCollab(async (world) => {
      const { access, asked } = comparing(world, () => [true, false]);
      const below = pull(access, "first", "main");
      write(access, "first", commit(), T0 + 1);
      const n = pull(access, "second", "first");
      const grown = commit();
      write(access, "first", grown, T0 + 2);
      const rewound = commit();
      write(access, "first", rewound, T0 + 3, true);
      PullsOps.submitReview(access, owner, n, { event: "APPROVE" }, T0 + 4);
      // After it, what the branch does shows nobody anything.
      write(access, "first", commit(), T0 + 5, true);
      merge(access, below, T0 + 6);
      write(access, "first", null, T0 + 7);
      await walkStep(access, "first", T0 + 8);
      const head = tipOf(access, "second");
      expect(asked[0]?.pairs).toEqual([
        { from: rewound, head },
        { from: grown, head },
      ]);
      expect(became(access, n)).toEqual(dropped("different"));
    });
  });

  it("is compared from there still when its head was pushed away and back before the approval", async () => {
    for (const how of ["approved", "set to merge"] as const)
      await withCollab(async (world) => {
        const { access, asked } = comparing(world, () => [true, false]);
        const { sql } = access.context;
        const below = pull(access, "first", "main");
        const n = pull(access, "second", "first");
        const read = tipOf(access, "first");
        const head = tipOf(access, "second") ?? "";
        const rewound = commit();
        write(access, "first", rewound, T0 + 1, true);
        write(access, "second", commit(), T0 + 2, true);
        write(access, "second", head, T0 + 3, true);
        expect(PullsSql.selectRevision(sql, n)).toBe(3);
        if (how === "approved")
          PullsOps.submitReview(access, owner, n, { event: "APPROVE" }, T0 + 4);
        else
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
            T0 + 4,
          );
        merge(access, below, T0 + 5);
        write(access, "first", null, T0 + 6);
        await walkStep(access, "first", T0 + 7);
        expect(asked[0]?.pairs).toEqual([
          { from: rewound, head },
          { from: read, head },
        ]);
        expect(became(access, n)).toMatchObject({
          base: "main",
          decision: "none",
          auto: false,
        });
      });
  });

  it("loses an approval of a commit nobody recorded, and one its base changed under by hand", async () => {
    for (const before of [
      (access: Repo.ContextAccess, n: number) => {
        access.context.sql.exec(
          "UPDATE reviews SET revision = 0, commit_oid = ?",
          "f".repeat(40),
        );
        return n;
      },
      (access: Repo.ContextAccess, n: number) => {
        const asOf = (base: string, now: number) =>
          PullsOps.editPull(
            access,
            person,
            {
              number: n,
              patch: { base: { ref: base, repoId: 1001 } },
              mentions: [],
            },
            now,
          );
        asOf("main", T0 + 2);
        asOf("first", T0 + 3);
        PullsOps.submitReview(
          access,
          owner,
          n,
          { event: "APPROVE", base: "first" },
          T0 + 4,
        );
        return n;
      },
    ])
      await withCollab(async (world) => {
        const { access } = comparing(world, () => [true]);
        const { n, land } = stack(access);
        before(access, n);
        land();
        await walkStep(access, "first", T0 + 7);
        expect(became(access, n)).toMatchObject({
          base: "main",
          decision: "none",
          auto: false,
        });
        expect(became(access, n).said.at(-1)).toBe("unknown");
      });
  });

  it("waits for an engine that can't be reached, then moves without them", async () => {
    await withCollab(async (world) => {
      const { access, asked } = comparing(world, () => "down");
      const { n, land } = stack(access);
      land();
      let tries = 0;
      for (;;) {
        access.context.sql.exec("DELETE FROM actor_queue");
        await walkStep(access, "first", T0 + 7, tries);
        if (PullsSql.selectRow(access.context.sql, n)?.baseRef === "main")
          break;
        tries += 1;
        expect(queued(access)).toContainEqual({
          type: "merge/base",
          scheduled: T0 + 7 + 5_000 * 2 ** (tries - 1),
        });
        expect(became(access, n)).toMatchObject({ auto: true, said: [] });
        expect(tries).toBeLessThan(10);
      }
      expect(asked).toHaveLength(tries + 1);
      expect(became(access, n)).toEqual(dropped("unknown"));
    });
  });

  it("is compared again when it's pushed to while the engine answers", async () => {
    await withCollab(async (world) => {
      const { access, asked } = comparing(world, () => {
        if (asked.length === 1)
          access.context.sql.exec(
            "UPDATE pulls SET head_oid = ? WHERE number = ?",
            "e".repeat(40),
            n,
          );
        return [asked.length === 1];
      });
      const { n, land } = stack(access);
      land();
      await walkStep(access, "first", T0 + 7);
      expect(became(access, n)).toMatchObject({ base: "first", auto: true });
      expect(isWaiting(access)).toBe(true);
      await walkStep(access, "first", T0 + 8);
      expect(became(access, n)).toEqual(dropped("different"));
    });
  });

  it("loses an approval from somebody held to other branches than its new base", async () => {
    await withCollab(async (world) => {
      const { access } = comparing(world, () => [true]);
      const { sql } = access.context;
      pull(access, "first", "main");
      const n = pull(access, "second", "first");
      const held = {
        ...owner,
        act: {
          ...owner.act,
          credential: { ...owner.act.credential, refs: [["refs/heads/first"]] },
        },
      };
      PullsOps.submitReview(access, held, n, { event: "APPROVE" }, T0 + 1);
      merge(access, 1, T0 + 5);
      write(access, "first", null, T0 + 6);
      await walkStep(access, "first", T0 + 7);
      expect(became(access, n)).toEqual(dropped("limited"));
      expect(PullsSql.selectRow(sql, n)?.baseRef).toBe("main");
    });
  });

  it("is moved without a call when nobody approved it or set it to merge", async () => {
    await withCollab(async (world) => {
      const { access, asked } = comparing(world, () => []);
      const below = pull(access, "first", "main");
      const n = pull(access, "second", "first");
      merge(access, below, T0 + 5);
      write(access, "first", null, T0 + 6);
      await walkStep(access, "first", T0 + 7);
      expect(became(access, n)).toMatchObject({
        base: "main",
        said: [undefined],
      });
      expect(asked).toEqual([]);
    });
  });
});
