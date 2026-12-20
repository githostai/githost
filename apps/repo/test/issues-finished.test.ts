// What agents finished here (src/issues/issues-finished.ts): whose it is, the words its closer wrote
// then, and the commit or pull request that did it, where githost recorded one.
import { AGENT_IDS } from "@githost/directory/read";
import { describe, expect, it } from "vitest";
import * as IssuesFinished from "../src/issues/issues-finished.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as ProvenanceSql from "../src/provenance/provenance-sql.ts";
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import type * as Repo from "../src/repo/repo.ts";
import { OWNER, T0, acting, withCollab } from "./fixtures/collab-world.ts";

const AGENT = AGENT_IDS + 1;
const OTHER_AGENT = AGENT_IDS + 2;
const MINUTE = 60_000;
const owner = acting(OWNER, "admin");
const agent = acting(AGENT, "write", OWNER);
const other = acting(OTHER_AGENT, "write", OWNER);

const opened = (
  access: Repo.ContextAccess,
  title: string,
  by: Issues.Acting = owner,
  at = T0,
): number =>
  IssuesOps.openIssue(access, by, { create: { title }, mentions: [] }, at)
    .number;

function closed(
  access: Repo.ContextAccess,
  number: number,
  at: number,
  by: Issues.Acting = agent,
  stateReason: Issues.StateReason = "completed",
): void {
  IssuesOps.editIssue(
    access,
    by,
    { number, patch: { state: "closed", stateReason }, mentions: [] },
    at,
  );
}

const said = (
  access: Repo.ContextAccess,
  number: number,
  body: string,
  at: number,
  by: Issues.Acting = agent,
): number =>
  IssuesOps.commentOn(access, by, { number, body, mentions: [] }, at).commentId;

const all = (access: Repo.ContextAccess, by?: number, limit = 20) =>
  IssuesFinished.finished(access.context.sql, { by, limit }).items;

describe("what agents finished", () => {
  it("is in the closer's words nearest to the close, before it or after, and nobody else's", async () => {
    await withCollab((access) => {
      const at = T0 + 60 * MINUTE;
      const before = opened(access, "Before");
      said(access, before, "I'm on it.", at - 30 * MINUTE);
      said(access, before, "It pages now.", at - 5_000);
      said(access, before, "Thanks!", at + 1_000, owner);
      closed(access, before, at);
      const after = opened(access, "After");
      closed(access, after, at + 1);
      said(access, after, "It sorts now.", at + 20_000);
      const taken = opened(access, "Taken back");
      closed(access, taken, at + 2);
      const id = said(access, taken, "Not so.", at + 3);
      IssuesOps.deleteComment(access, agent, id, at + 4);
      const silent = opened(access, "Silent");
      said(access, silent, "Perhaps tomorrow.", at - 2 * MINUTE);
      closed(access, silent, at + 5);
      expect(all(access).map((x) => [x.title, x.words, x.by])).toEqual([
        ["Silent", null, AGENT],
        ["Taken back", null, AGENT],
        ["After", "It sorts now.", AGENT],
        ["Before", "It pages now.", AGENT],
      ]);
    });
  });

  it("leaves out what people closed, what was given up, and what's open again", async () => {
    await withCollab((access) => {
      const at = T0 + 60 * MINUTE;
      closed(access, opened(access, "A person's"), at, owner);
      closed(access, opened(access, "Given up"), at, agent, "not_planned");
      const again = opened(access, "Open again");
      closed(access, again, at);
      IssuesOps.editIssue(
        access,
        owner,
        { number: again, patch: { state: "open" }, mentions: [] },
        at + 1,
      );
      expect(all(access)).toEqual([]);
    });
  });

  it("leaves out an issue its closer opened a moment before, unless a commit closed it", async () => {
    await withCollab((access) => {
      closed(
        access,
        opened(access, "A record of a finding", agent),
        T0 + 25_000,
      );
      closed(
        access,
        opened(access, "Somebody else's, fixed fast"),
        T0 + 25_000,
      );
      closed(access, opened(access, "Its own, worked on", agent), T0 + 3e5);
      const pushed = opened(access, "Its own, by a commit", agent);
      const row = IssuesSql.selectRow(access.context.sql, pushed);
      if (row === undefined) throw new Error("no issue");
      IssuesOps.setState(
        access,
        agent,
        row,
        {
          state: "closed",
          stateReason: "completed",
          commitOid: "ab12".repeat(10),
          pull: 9,
        },
        T0 + 4e5,
      );
      expect(all(access).map((x) => [x.title, x.commitOid, x.pull])).toEqual([
        ["Its own, by a commit", "ab12".repeat(10), 9],
        ["Its own, worked on", null, null],
        ["Somebody else's, fixed fast", null, null],
      ]);
    });
  });

  it("answers no id the words shorten: whether a commit is still here is the commit page's to say", async () => {
    await withCollab((access) => {
      const gone = "1387cd0e6c" + "0".repeat(30);
      ProvenanceSql.recordCommits(
        access.context.sql,
        [gone],
        { ref: null, act: agent.act, session: null },
        1,
        T0,
      );
      const n = opened(access, "Named");
      closed(access, n, T0 + 60 * MINUTE);
      said(access, n, "Fixed in 1387cd0e6c.", T0 + 60 * MINUTE);
      expect(JSON.stringify(all(access))).not.toContain(gone);
      expect(all(access)[0]?.words).toBe("Fixed in 1387cd0e6c.");
    });
  });

  it("reads bounded rows with 600 closed, most of them records", async () => {
    await withCollab((access) => {
      for (let i = 0; i < 600; i++)
        closed(
          access,
          opened(access, "R" + String(i), i % 20 === 0 ? owner : agent, T0 + i),
          T0 + i + 1_000,
        );
      const { sql } = access.context;
      const cursors: { rowsRead: number }[] = [];
      const counted = {
        exec: (q: string, ...args: SqlStorageValue[]) => {
          const c = sql.exec(q, ...args);
          cursors.push(c);
          return c;
        },
      } as SqlStorage;
      const r = IssuesFinished.finished(counted, { by: undefined, limit: 20 });
      expect(r.items).toHaveLength(20);
      const read = cursors.reduce((n, c) => n + c.rowsRead, 0);
      expect(read).toBeLessThan(900);
    });
  });

  it("answers one agent's when asked, the newest, as many as asked", async () => {
    await withCollab((access) => {
      for (let i = 1; i <= 3; i++)
        closed(
          access,
          opened(access, `A${String(i)}`),
          T0 + i * 10 * MINUTE,
          agent,
        );
      closed(access, opened(access, "B"), T0 + 60 * MINUTE, other);
      expect(all(access, undefined, 2).map((x) => x.title)).toEqual([
        "B",
        "A3",
      ]);
      expect(all(access, AGENT, 2).map((x) => x.title)).toEqual(["A3", "A2"]);
      expect(all(access, OTHER_AGENT).map((x) => x.title)).toEqual(["B"]);
      expect(all(access, OWNER)).toEqual([]);
    });
  });
});
