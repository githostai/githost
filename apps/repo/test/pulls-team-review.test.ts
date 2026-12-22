// A team asked to review a pull request (githost#400): whom that tells and what each has to do, read from what
// the Repo sends each Inbox once the queue has read the team, and how it ends.
import { describe, expect, it } from "vitest";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as NotifyActor from "../src/notify/notify-actor.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";

const owner = acting(OWNER, "admin");
const agent = acting(AGENT, "write", OWNER);
const other = acting(OTHER, "read");
const CORE = 9;
const DESIGN = 10;
/** Someone in both teams. */
const BOTH = 77;
const TEAMS: ReadonlyMap<number, readonly number[]> = new Map([
  // The author, who asked, one asked by name in some tests, a member of both, and one more.
  [CORE, [AGENT, OWNER, PERSON, OTHER, BOTH]],
  [DESIGN, [BOTH]],
]);

function open(access: Repo.ContextAccess, draft = false): number {
  return PullsOps.openPull(
    access,
    agent,
    {
      create: {
        title: "Wrap the header",
        head: { ref: "feature", oid: "b".repeat(40), repoId: 1001 },
        base: { ref: "main", oid: "a".repeat(40), repoId: 1001 },
        draft,
      },
      mentions: [],
    },
    T0,
  ).number;
}

const ask = (
  access: Repo.ContextAccess,
  number: number,
  teams: readonly number[],
  mode: "add" | "remove" = "add",
  accounts: readonly number[] = [],
): void => {
  PullsOps.requestReviewers(
    access,
    owner,
    { number, accounts, teams, mode },
    T0 + 1,
  );
};

/** Run every page of teams that's queued, a page of `size` members at a time. */
async function readTeams(
  access: Repo.ContextAccess,
  size = 100,
  teams: ReadonlyMap<number, readonly number[]> = TEAMS,
): Promise<void> {
  const withTeams: Repo.ContextAccess = {
    ...access,
    context: {
      ...access.context,
      ports: {
        ...access.context.ports,
        tenant: {
          ...access.context.ports.tenant,
          teamMembers: (_org, ids, after) => {
            const all = [...new Set(ids.flatMap((id) => teams.get(id) ?? []))]
              .filter((id) => id > after)
              .toSorted((a, b) => a - b);
            const members = all.slice(0, size);
            return Promise.resolve({
              members,
              next: all.length > size ? (members.at(-1) ?? null) : null,
            });
          },
        },
      },
    },
  };
  for (;;) {
    const [row] = access.context.sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'notify/team-page' RETURNING payload",
      )
      .toArray();
    if (row === undefined) return;
    await NotifyActor.receive(
      withTeams,
      JSON.parse(row.payload) as NotifyActor.Message,
    );
  }
}

/** What each Inbox was last told of `facet`: whether the review's asked of them, or that it's their `turn`. */
function asked(
  access: Repo.ContextAccess,
  facet: "review" | "turn" = "review",
): Record<number, boolean> {
  const out: Record<number, boolean> = {};
  for (const r of ReplicationOps.pending(access.context)) {
    const item = JSON.parse(r.event) as {
      readonly delivery?: {
        readonly state?: { readonly now?: Readonly<Record<string, string>> };
      };
    };
    const review = item.delivery?.state?.now?.[facet];
    if (review !== undefined)
      out[Number(r.dest.replace("inbox:", ""))] = review === "1";
  }
  return out;
}

describe("a team asked for a review (githost#400)", () => {
  it("asks each member as if by name, but for the author, whoever asked and one asked by name, who hears once", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const n = open(access);
      ask(access, n, [CORE], "add", [PERSON]);
      // The write itself reads no team.
      expect(asked(access)).toEqual({ [PERSON]: true });
      const before = ReplicationOps.pending(access.context).length;
      await readTeams(access);
      expect(asked(access)).toEqual({
        [PERSON]: true,
        [OTHER]: true,
        [BOTH]: true,
      });
      const more = ReplicationOps.pending(access.context).slice(before);
      expect(more.map((r) => r.dest)).not.toContain("inbox:" + String(PERSON));
      // Subscribed, so they hear it closed.
      expect(IssuesSql.selectSubscription(sql, n, OTHER)?.reason).toBe(
        "review",
      );
    });
  });

  it("is over for all of them once one reviews, a comment included, and not when its author comments", async () => {
    await withCollab(async (access) => {
      const { sql } = access.context;
      const n = open(access);
      ask(access, n, [CORE]);
      await readTeams(access);
      PullsOps.submitReview(
        access,
        agent,
        n,
        { event: "COMMENT", body: "Ready for you.", teams: [CORE] },
        T0 + 2,
      );
      expect(PullsSql.selectReviewers(sql, n).teams).toEqual([CORE]);
      PullsOps.submitReview(
        access,
        other,
        n,
        { event: "COMMENT", body: "Why two headers?", teams: [CORE] },
        T0 + 3,
      );
      expect(PullsSql.selectReviewers(sql, n).teams).toEqual([]);
      await readTeams(access);
      const now = asked(access);
      expect(now).toMatchObject({
        [PERSON]: false,
        [OTHER]: false,
        [BOTH]: false,
      });
      expect(Object.values(now)).not.toContain(true);
    });
  });

  it("is over when it's withdrawn, but not for a member asked by name or through another team, a page at a time", async () => {
    for (const size of [100, 1])
      await withCollab(async (access) => {
        const n = open(access);
        ask(access, n, [CORE, DESIGN], "add", [PERSON]);
        await readTeams(access, size);
        ask(access, n, [CORE], "remove");
        await readTeams(access, size);
        expect(asked(access)).toEqual({
          [PERSON]: true,
          [OTHER]: false,
          [BOTH]: true,
        });
      });
  });

  it("asks nobody when it's withdrawn before the team is read", async () => {
    await withCollab(async (access) => {
      const n = open(access);
      ask(access, n, [CORE]);
      ask(access, n, [CORE], "remove");
      await readTeams(access);
      expect(Object.values(asked(access))).not.toContain(true);
    });
  });

  it("says whose move it is to each member: held back on a draft, theirs once it's ready", async () => {
    await withCollab(async (access) => {
      const n = open(access, true);
      ask(access, n, [CORE]);
      await readTeams(access);
      expect(asked(access)).toMatchObject({ [OTHER]: true });
      expect(asked(access, "turn")).toMatchObject({
        [OTHER]: false,
        [BOTH]: false,
      });
      PullsOps.editPull(
        access,
        agent,
        { number: n, patch: { draft: false }, mentions: [] },
        T0 + 2,
      );
      await readTeams(access, 1);
      expect(asked(access, "turn")).toMatchObject({
        [OTHER]: true,
        [BOTH]: true,
      });
    });
  });

  it("reads more teams than one call takes in calls of ten", async () => {
    await withCollab(async (access) => {
      const n = open(access);
      const many = Array.from({ length: 12 }, (_, i) => 100 + i);
      ask(access, n, many);
      const { sql } = access.context;
      sql.exec("DELETE FROM actor_queue WHERE type = 'notify/team-page'");
      PullsOps.submitReview(
        access,
        other,
        n,
        { event: "COMMENT", body: "All of it.", teams: many },
        T0 + 2,
      );
      const pages = sql
        .exec<{ payload: string }>(
          "SELECT payload FROM actor_queue WHERE type = 'notify/team-page'",
        )
        .toArray()
        .map((r) => JSON.parse(r.payload) as { ids: number[]; turn?: number })
        .filter((m) => m.turn === undefined);
      expect(pages.map((m) => m.ids)).toEqual([
        many.slice(0, 10),
        many.slice(10),
      ]);
    });
  });

  it("reads a full page of a team within its declared rows, asking and ending", async () => {
    const members = Array.from({ length: 100 }, (_, i) => 500_000 + i);
    const costs = await withCollab(async (access) => {
      const { sql } = access.context;
      const n = open(access);
      const out: { read: number; written: number }[] = [];
      for (const mode of ["add", "remove"] as const) {
        ask(access, n, [CORE], mode);
        const exec = sql.exec.bind(sql);
        const cursors: { rowsRead: number; rowsWritten: number }[] = [];
        sql.exec = ((query: string, ...bindings: unknown[]) => {
          const c = exec(query, ...bindings);
          cursors.push(c);
          return c;
        }) as typeof sql.exec;
        try {
          await readTeams(access, 100, new Map([[CORE, members]]));
        } finally {
          sql.exec = exec;
        }
        out.push({
          read: cursors.reduce((t, c) => t + c.rowsRead, 0),
          written: cursors.reduce((t, c) => t + c.rowsWritten, 0),
        });
      }
      return out;
    });
    const declared = NotifyActor.policies["notify/team-page"].rows;
    console.info("notify/team-page, asked for a review:", costs);
    for (const c of costs) {
      expect(c.read).toBeLessThanOrEqual(declared?.read ?? 0);
      expect(c.written).toBeLessThanOrEqual(declared?.written ?? 0);
    }
  });
});
