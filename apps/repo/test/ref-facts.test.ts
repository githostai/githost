// What a listing shows as a repository's latest push (ref_facts, migration 0018): the latest push to
// a branch or a tag. Coordination refs (land.ts's refs/landing/ queue, review refs, the merge
// queue's gh-readonly-queue/ branches) never stand for the work (walker's /repos, 8c7bf019). Nor does
// a save of an agent's unpushed work (an ended/ branch), which isn't a push.
import { actOf } from "./fixtures/acts.ts";
import { describe, expect, it } from "vitest";
import * as RefsOps from "../src/refs/refs-ops.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import type * as Refs from "../src/refs/refs.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import { AGENT, PERSON, T0, withCollab } from "./fixtures/collab-world.ts";

const Z = "0".repeat(40);
const H1 = "1".repeat(40);

const write = (by: number): Refs.Write => ({
  act: actOf(by),
  reason: "push",
  session: null,
});

function push(
  access: Repo.ContextAccess,
  ref: string,
  w: Refs.Write,
  at = T0 + 1,
  /** Makes the ref, or deletes it. */
  does: "make" | "delete" = "make",
): void {
  const [old, to] = does === "make" ? [Z, H1] : [H1, Z];
  access.context.storage.transactionSync(() => {
    const [r] = RefsOps.apply(
      access,
      [{ name: ref, old, new: to, forced: false }],
      w,
      at,
      true,
    );
    expect(r?.ok).toBe(true);
  });
}

/** What a listing shows of the pushes here, and the count of refs. */
const shown = (sql: Repo.ContextAccess["context"]["sql"]) => ({
  ...RefsSql.selectFacts(sql),
  pushedAt: RepoSql.select(sql)?.pushedAt,
});

const SAVE = "refs/heads/ended/helper/2026-12-24T10-00-00Z";

describe("a repository's latest push, as listed", () => {
  it("is the latest push to a branch or tag; queue and review refs after it don't move it", async () => {
    const person = write(PERSON);
    const agent = write(AGENT);
    await withCollab((access) => {
      const { sql } = access.context;
      push(access, "refs/heads/topic", person);
      push(access, "refs/landing/queue/001-someone", agent);
      push(access, "refs/heads/gh-readonly-queue/main/pr-1-abc", agent);
      push(access, "refs/reviews/1/head", agent);
      expect(RefsSql.selectFacts(sql)).toMatchObject({
        lastPushRef: "refs/heads/topic",
        lastPushAgent: PERSON,
      });
      push(access, "refs/tags/v1", agent);
      expect(RefsSql.selectFacts(sql)).toMatchObject({
        lastPushRef: "refs/tags/v1",
        lastPushAgent: AGENT,
      });
      return Promise.resolve();
    });
  });

  it("isn't a save of an agent's unpushed work, made or deleted, and a save isn't counted", async () => {
    const person = write(PERSON);
    const agent = write(AGENT);
    await withCollab((access) => {
      const { sql } = access.context;
      push(access, "refs/heads/topic", person, T0 + 1);
      const before = shown(sql);
      expect(before).toMatchObject({
        lastPushRef: "refs/heads/topic",
        lastPushAgent: PERSON,
        pushedAt: T0 + 1,
      });
      push(access, SAVE, agent, T0 + 2);
      expect(shown(sql)).toEqual(before);
      push(access, SAVE, agent, T0 + 3, "delete");
      expect(shown(sql)).toEqual(before);
      // A branch whose name only looks like one is a branch.
      push(access, "refs/heads/ended-early", agent, T0 + 4);
      expect(shown(sql)).toEqual({
        refs: before.refs + 1,
        lastPushRef: "refs/heads/ended-early",
        lastPushAgent: AGENT,
        pushedAt: T0 + 4,
      });
      return Promise.resolve();
    });
  });

  it("is put back where a save stood as it before version 22, from the log's newest updates", async () => {
    const migration = RefsSql.migrations.find(
      (m) => m.name === "saves-arent-pushes",
    );
    if (migration === undefined || !("sql" in migration))
      throw new Error("no migration");
    const { sql: statements } = migration;
    await withCollab((access) => {
      const { sql } = access.context;
      push(access, "refs/heads/topic", write(PERSON), T0 + 1);
      const before = shown(sql);
      // Nothing to put right: nothing changes.
      sql.exec(statements);
      expect(shown(sql)).toEqual(before);
      push(access, SAVE, write(AGENT), T0 + 2);
      // As the older triggers and the older write left them.
      const asBefore = (): void => {
        sql.exec(
          "UPDATE ref_facts SET refs = refs + 1, last_push_ref = ?, last_push_agent = ?",
          SAVE,
          AGENT,
        );
        sql.exec("UPDATE repo SET pushed_at = ?", T0 + 2);
      };
      asBefore();
      sql.exec(statements);
      expect(shown(sql)).toEqual(before);
      // The push is further back than the migration looks: nobody is named, and the time stays.
      asBefore();
      sql.exec(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1000) " +
          "INSERT INTO ref_log (ref, old, new, act, at, reason) " +
          "SELECT 'refs/reviews/1/' || i, ?, ?, (SELECT act FROM ref_log LIMIT 1), ?, 'push' FROM n",
        Z,
        H1,
        T0 + 3,
      );
      sql.exec(statements);
      expect(shown(sql)).toEqual({
        refs: before.refs,
        lastPushRef: null,
        lastPushAgent: null,
        pushedAt: T0 + 2,
      });
      return Promise.resolve();
    });
  });
});
