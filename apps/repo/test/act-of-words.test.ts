// What an issue, a comment and a line comment keep of who wrote them (githost#127): their act, which
// names the session an agent wrote in, as a pull request's and a review's does. What keeping it costs.
import type { SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as Acts from "../src/acts/acts.ts";
import * as IssuesDelete from "../src/issues/issues-delete.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import { actOf } from "./fixtures/acts.ts";
import {
  AGENT,
  OWNER,
  PERSON,
  T0,
  acting,
  withAct,
  withCollab,
} from "./fixtures/collab-world.ts";
import { rowsIn } from "./rows-of.ts";

const owner = acting(OWNER, "admin");
const agent = withAct(acting(AGENT, "write", OWNER), { session: "s-wrote" });
const A = "a".repeat(40);
const B = "b".repeat(40);

const issue = (access: Repo.ContextAccess, by: Issues.Acting): number =>
  IssuesOps.openIssue(
    access,
    by,
    { create: { title: "An issue" }, mentions: [] },
    T0,
  ).number;

const comment = (
  access: Repo.ContextAccess,
  by: Issues.Acting,
  number: number,
  at = T0 + 1,
): number =>
  IssuesOps.commentOn(
    access,
    by,
    { number, body: "I chose the slower way because…", mentions: [] },
    at,
  ).commentId;

/** The act kept on the row `key` = `id` of `table`; null where none is. */
function kept(
  sql: SqlStorage,
  table: "issues" | "issue_comments" | "review_comments",
  id: number,
): Acts.Val | null {
  const key = table === "issues" ? "number" : "comment_id";
  const { act } = sql
    .exec<{ act: number | null }>(
      `SELECT act FROM ${table} WHERE ${key} = ?`,
      id,
    )
    .one();
  return act === null ? null : ActsSql.select(sql, act);
}

describe("the act of an issue and a comment", () => {
  it("names the session an agent wrote each in, and whom it answered to", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = issue(access, agent);
      const c = comment(access, agent, n);
      const pull = PullsOps.openPull(
        access,
        agent,
        {
          create: {
            title: "Wrap the header",
            head: { ref: "feature", oid: B, repoId: 1001 },
            base: { ref: "main", oid: A, repoId: 1001 },
          },
          mentions: [],
        },
        T0 + 2,
      ).number;
      const line = PullsOps.commentOnLine(
        access,
        agent,
        pull,
        { body: "Why 3?", path: "a.ts", line: 3, side: "RIGHT" },
        T0 + 3,
      ).commentId;
      return [
        kept(sql, "issues", n),
        kept(sql, "issue_comments", c),
        kept(sql, "review_comments", line),
      ];
    });
    for (const act of out)
      expect(act).toMatchObject({
        accountId: AGENT,
        session: "s-wrote",
        chain: [OWNER],
      });
  });

  it("stays whoever wrote it when somebody else edits it", async () => {
    const act = await withCollab((access) => {
      const c = comment(access, agent, issue(access, owner));
      IssuesOps.editComment(
        access,
        owner,
        { commentId: c, body: "Put another way", mentions: [] },
        T0 + 2,
      );
      return kept(access.context.sql, "issue_comments", c);
    });
    expect(act).toMatchObject({ accountId: AGENT, session: "s-wrote" });
  });

  it("has no session where none wrote it: a person, a mod, a CI job and githost itself", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const n = issue(access, owner);
      const by = (over: Partial<Acts.Def>) =>
        kept(sql, "issue_comments", comment(access, withAct(owner, over), n));
      return {
        person: by({}),
        mod: by({ hook: "labels" }),
        job: by({ job: { runId: 7, jobId: 8 } }),
        githost: by(Acts.nobody),
      };
    });
    expect(out.person).toMatchObject({ accountId: OWNER, session: null });
    expect(out.mod).toMatchObject({ hook: "labels", session: null });
    expect(out.job).toMatchObject({
      job: { runId: 7, jobId: 8 },
      session: null,
    });
    // Nobody githost can name, which isn't the null of a comment from before this was kept.
    expect(out.githost).toMatchObject({ id: Acts.NOBODY, session: null });
  });

  it("comes back with a deleted issue", async () => {
    const act = await withCollab((access) => {
      const n = issue(access, agent);
      IssuesDelete.deleteIssue(access, owner, n, T0 + 1);
      IssuesDelete.restoreIssue(access, owner, n, T0 + 2);
      return kept(access.context.sql, "issues", n);
    });
    expect(act).toMatchObject({ session: "s-wrote" });
  });
});

describe("what keeping it costs", () => {
  it("writes the act once for a session, and nothing more for each comment after", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const n = issue(access, owner);
      const acts = () =>
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM acts").one().n;
      const before = acts();
      const costs = [];
      for (let i = 1; i <= 3; i += 1)
        costs.push(
          await rowsIn(sql, async () => {
            comment(access, agent, n, T0 + i);
          }),
        );
      return { costs, made: acts() - before };
    });
    expect(out.made).toBe(1);
    const [first, second, third] = out.costs;
    expect(third?.written).toBe(second?.written);
    expect(first?.written).toBeGreaterThan(second?.written ?? 0);
  });

  it("reads one row for each other credential a person has written here with", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const n = issue(access, owner);
      const person = acting(PERSON, "write");
      comment(access, person, n);
      const cost = () =>
        rowsIn(sql, async () => {
          ActsSql.put(sql, person.act);
        });
      const few = await cost();
      const whole = await rowsIn(sql, async () => {
        comment(access, person, n, T0 + 2);
      });
      for (let i = 0; i < 100; i += 1)
        ActsSql.put(
          sql,
          actOf(PERSON, null, {
            credential: {
              ...person.act.credential,
              kind: "token",
              id: `t${String(i)}`,
            },
          }),
        );
      // The newest of them, which is found last.
      const last = withAct(person, {
        credential: { ...person.act.credential, kind: "token", id: "t99" },
      });
      const many = await rowsIn(sql, async () => {
        ActsSql.put(sql, last.act);
      });
      const wholeMany = await rowsIn(sql, async () => {
        comment(access, last, n, T0 + 3);
      });
      return { few, many, whole, wholeMany };
    });
    expect(out.many.written).toBe(0);
    expect(out.many.read).toBeLessThanOrEqual(2 * 101 + 2);
  });
});
