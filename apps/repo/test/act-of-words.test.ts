// What an issue, a comment and a line comment keep of who wrote them (githost#127): their act, which
// names the session an agent wrote in, as a pull request's and a review's does. What keeping it costs.
import { accountOf } from "../src/issues/outside.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import { AGENT_IDS } from "@githost/directory/read";
import type { Principal } from "@githost/lib/claims";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as Acts from "../src/acts/acts.ts";
import * as IssuesDelete from "../src/issues/issues-delete.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSessions from "../src/issues/issues-sessions.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSessions from "../src/pulls/pulls-sessions.ts";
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
import { applyDirectory } from "./directory.ts";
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

describe("who is shown the session something was written in", () => {
  const ORG = 7300;
  const MAKER = 7301;
  const ORG_OWNER = 7302;
  const STRANGER = 7303;
  const LEAD = AGENT_IDS + 900;

  beforeAll(async () => {
    await applyDirectory(env.directory);
    await env.directory
      .prepare("INSERT INTO org_owners (account_id, org_id) VALUES (?, ?)")
      .bind(ORG_OWNER, ORG)
      .run();
  });

  const reader = (id: number, over: Partial<Principal> = {}): Principal => ({
    kind: "user",
    id,
    login: "u" + String(id),
    owner: null,
    chain: [],
    token: null,
    grantVersion: null,
    credential: { kind: "signed-in" },
    session: null,
    ...over,
  });

  /** `n` agents of ORG's that LEAD made for MAKER, and one of OWNER's own, each with a comment on one issue. */
  async function shownTo(
    claims: Principal | undefined,
    n = 1,
    down = false,
  ): Promise<{
    readonly orgs: readonly (string | undefined)[];
    readonly own: string | undefined;
    readonly issue: string | undefined;
    readonly reads: number;
  }> {
    return withCollab(async (access) => {
      const number = issue(access, agent);
      const by = Array.from({ length: n }, (_, i) =>
        withAct(acting(AGENT_IDS + 901 + i, "write", ORG), {
          session: "s-" + String(i),
          chain: [LEAD, MAKER],
        }),
      );
      by.forEach((a, i) => comment(access, a, number, T0 + 1 + i));
      comment(access, agent, number, T0 + 50);
      let asked = 0;
      const session = env.directory.withSession();
      const directory = reads({
        withSession: () => ({
          prepare: (sql) => {
            asked += 1;
            if (down) throw new Error("the directory is down");
            return session.prepare(sql);
          },
          batch: () => Promise.reject(new Error("one query is enough")),
          getBookmark: () => session.getBookmark(),
        }),
      });
      const page = await IssuesSessions.page(
        { ...access, claims, context: { ...access.context, directory } },
        PullsOps.readIssuePage(access, null, number, {}),
      );
      const said = page.timeline.head.flatMap((i) =>
        i.kind === "comment" ? [i.comment] : [],
      );
      const [own] = said.filter((c) => accountOf(c.author).accountId === AGENT);
      return {
        orgs: said
          .filter((c) => accountOf(c.author).ownerId === ORG)
          .map((c) => c.session),
        own: own?.session,
        issue: page.issue.session,
        reads: asked,
      };
    });
  }

  it("shows it to whoever answers for the agent, and to its organization's owner", async () => {
    // The agent that wrote it, the one that made that, the person above them, and the owner: the last alone
    // needs the directory asked. OWNER's own agent, on the same page, is none of theirs.
    for (const [who, reads] of [
      [reader(AGENT_IDS + 901, { kind: "agent", owner: ORG }), 0],
      [reader(LEAD, { kind: "agent", owner: ORG }), 0],
      [reader(MAKER), 1],
      [reader(ORG_OWNER), 1],
    ] as const) {
      const out = await shownTo(who);
      expect([who.id, out.orgs, out.own, out.issue]).toEqual([
        who.id,
        ["s-0"],
        undefined,
        undefined,
      ]);
      expect(out.reads).toBe(reads);
    }
    const owner = await shownTo(reader(OWNER));
    expect([owner.orgs, owner.own, owner.issue]).toEqual([
      [undefined],
      "s-wrote",
      "s-wrote",
    ]);
  });

  it("says nothing to a stranger, to somebody signed out, or to a fine-grained token", async () => {
    const narrow = reader(MAKER, {
      token: {
        id: "t-1",
        scopes: { issues: "write" },
        repos: "all",
        refs: [],
        paths: [],
        expiresAt: null,
        agentsOrg: null,
      },
    });
    for (const who of [reader(STRANGER), undefined, narrow])
      expect(await shownTo(who)).toMatchObject({
        orgs: [undefined],
        own: undefined,
        issue: undefined,
      });
  });

  it("still answers when the directory can't, with the sessions of the reader's own agents", async () => {
    const maker = await shownTo(reader(MAKER), 1, true);
    expect([maker.orgs, maker.own, maker.reads]).toEqual([
      ["s-0"],
      undefined,
      1,
    ]);
    expect((await shownTo(reader(ORG_OWNER), 1, true)).orgs).toEqual([
      undefined,
    ]);
  });

  it("asks the directory once, however many agents wrote", async () => {
    const [one, many] = [
      await shownTo(reader(ORG_OWNER), 1),
      await shownTo(reader(ORG_OWNER), 15),
    ];
    expect(many.orgs).toEqual(
      Array.from({ length: 15 }, (_, i) => "s-" + String(i)),
    );
    expect([one.reads, many.reads]).toEqual([1, 1]);
  });

  it("shows a pull request's, its reviews' and its line comments'", async () => {
    const shown = await withCollab(async (access) => {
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
        T0,
      ).number;
      comment(access, agent, pull);
      const reviewer = withAct(acting(AGENT_IDS + 950, "write", OWNER), {
        session: "s-review",
        chain: [OWNER],
      });
      PullsOps.submitReview(
        access,
        reviewer,
        pull,
        {
          event: "COMMENT",
          body: "One question.",
          comments: [{ body: "Why 3?", path: "a.ts", line: 3, side: "RIGHT" }],
        },
        T0 + 2,
      );
      const read = async (claims: Principal) => {
        const page = await PullsSessions.page(
          { ...access, claims },
          PullsOps.readPullPage(access, null, pull, {}),
        );
        return [
          page.pull.issue.session,
          page.timeline.head.flatMap((i) =>
            i.kind === "comment" ? [i.comment.session] : [],
          ),
          page.reviews.map((r) => r.session),
          page.threads.items.flatMap((t) => t.comments.map((c) => c.session)),
          // And on the pages after the first, as Files changed reads them.
          (
            await PullsSessions.threads(
              { ...access, claims },
              PullsOps.threads(access, null, pull, 0, 10, "asc"),
            )
          ).items.flatMap((t) => t.comments.map((c) => c.session)),
        ];
      };
      return [await read(reader(OWNER)), await read(reader(STRANGER))];
    });
    expect(shown).toEqual([
      ["s-wrote", ["s-wrote"], ["s-review"], ["s-review"], ["s-review"]],
      [undefined, [undefined], [undefined], [undefined], [undefined]],
    ]);
  });
});
