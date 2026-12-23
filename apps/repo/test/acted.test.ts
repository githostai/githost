// When an agent was last at work here (githost/githost#907): kept as it does something itself, and said of an
// issue's assignee once it's been quiet for days, never sooner and never as a time.
import { AGENT_IDS } from "@githost/directory/read";
import type { SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import migrationAgents from "../migrations/acted/0001-agents.sql";
import * as ActedSql from "../src/acted/acted-sql.ts";
import type * as Acts from "../src/acts/acts.ts";
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as Record from "../src/events/record.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import type * as Repo from "../src/repo/repo.ts";
import { actOf } from "./fixtures/acts.ts";
import { OWNER, T0, acting, withCollab } from "./fixtures/collab-world.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const AGENT = AGENT_IDS + 7;
const BUSY = AGENT_IDS + 8;
const NEVER = AGENT_IDS + 9;
const owner = acting(OWNER, "admin");

const whenOf = (sql: SqlStorage, id: number): number | undefined =>
  sql
    .exec<{ at: number }>("SELECT at FROM agent_acted WHERE agent_id = ?", id)
    .toArray()[0]?.at;

/** An event `who` is the actor of, done by `over`'s act. */
function does(
  access: Repo.ContextAccess,
  who: number,
  at: number,
  over: Partial<Acts.Def> = {},
): void {
  const { context } = access;
  Record.event(
    context,
    {
      type: "issues.edited",
      actor: { accountId: who, ownerId: who === OWNER ? null : OWNER },
      subject: { kind: "issue", id: "1" },
      payload: {},
    },
    at,
    {
      act: ActsSql.put(
        context.sql,
        actOf(who, who === OWNER ? null : OWNER, over),
      ),
    },
  );
}

const open = (access: Repo.ContextAccess, to: readonly number[]): number => {
  const { number } = IssuesOps.openIssue(
    access,
    owner,
    { create: { title: "T" }, mentions: [] },
    T0,
  );
  IssuesOps.assignIssue(access, owner, number, to, "add", T0);
  return number;
};

describe("when an agent was last at work here", () => {
  it("is kept once an hour as it does something itself, and never of a person", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      open(access, []);
      does(access, AGENT, T0);
      does(access, OWNER, T0);
      expect(whenOf(sql, AGENT)).toBe(T0);
      expect(whenOf(sql, OWNER)).toBeUndefined();
      does(access, AGENT, T0 + HOUR - 1);
      expect(whenOf(sql, AGENT)).toBe(T0);
      does(access, AGENT, T0 + HOUR);
      expect(whenOf(sql, AGENT)).toBe(T0 + HOUR);
      // Never back: a status that arrives late.
      ActedSql.note(sql, AGENT, T0 - DAY);
      expect(whenOf(sql, AGENT)).toBe(T0 + HOUR);
    });
  });

  it("isn't moved by what's done later in its name", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      open(access, []);
      const { credential } = actOf(AGENT, OWNER);
      does(access, AGENT, T0, {
        credential: { ...credential, kind: "service" },
      });
      does(access, AGENT, T0, { hook: "labels" });
      does(access, AGENT, T0, { job: { runId: 1, jobId: 2 } });
      expect(whenOf(sql, AGENT)).toBeUndefined();
    });
  });

  it("is said of an issue's agents after two days, in whole days, and lists those issues alone", async () => {
    await withCollab((access) => {
      const { sql, entity } = access.context;
      const quiet = open(access, [AGENT]);
      const both = open(access, [AGENT, BUSY]);
      const busy = open(access, [BUSY]);
      const never = open(access, [NEVER, OWNER]);
      open(access, []);
      does(access, AGENT, T0);
      const list = (now: number, query: Issues.Query = {}) => {
        const got = IssuesSql.list(sql, entity.repoId, query, now, 10);
        return { numbers: got.items.map((i) => i.number), quiet: got.quiet };
      };
      expect(list(T0 + 2 * DAY - 1).quiet).toEqual([]);
      expect(list(T0 + 2 * DAY - 1, { assignee: "quiet" }).numbers).toEqual([]);
      does(access, BUSY, T0 + 4 * DAY);
      const now = T0 + 5 * DAY - 1;
      // One never seen here says nothing: nor does a person.
      expect(list(now).quiet).toEqual([{ agentId: AGENT, days: 4 }]);
      expect(list(now, { numbers: [busy, never] }).quiet).toEqual([]);
      expect(list(now, { assignee: "quiet" })).toEqual({
        numbers: [both, quiet],
        quiet: [{ agentId: AGENT, days: 4 }],
      });
    });
  });

  it("starts from the log and the statuses already here, the later of the two", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      open(access, []);
      does(access, AGENT, T0);
      does(access, AGENT, T0 + 10);
      does(access, BUSY, T0 + 20);
      does(access, OWNER, T0 + 30);
      const said = (seq: number, agent: number, at: number) =>
        sql.exec(
          "INSERT INTO said (home_id, status_id, agent_id, at, text, issue_number) VALUES (1, ?, ?, ?, 'On it', 1)",
          seq,
          agent,
          at,
        );
      said(1, AGENT, T0 + 5);
      said(2, BUSY, T0 + 25);
      said(3, NEVER, T0 + 1);
      // Spent on an issue here, later than anything it wrote; and on a rule's, which isn't an issue here.
      const spent = (subject: string, agent: number, at: number) =>
        sql.exec(
          "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES (?, ?, ?, ?, 1, ?)",
          subject,
          agent,
          agent,
          OWNER,
          at,
        );
      spent("#1", NEVER, T0 + 40);
      spent("mod/r0", BUSY, T0 + 50);
      sql.exec("DROP TABLE agent_acted");
      sql.exec(migrationAgents);
      expect(
        sql
          .exec("SELECT agent_id AS id, at FROM agent_acted ORDER BY agent_id")
          .toArray(),
      ).toEqual([
        { id: AGENT, at: T0 + 10 },
        { id: BUSY, at: T0 + 25 },
        { id: NEVER, at: T0 + 40 },
      ]);
    });
  });
});
