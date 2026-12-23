// The lists of a repository with more issues and pull requests than a list looks through: what a page
// holds, where it goes on from, what its counts say, and that it reads no more as the repository grows.
import type { SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { AGENT_IDS } from "@githost/directory/read";
import * as ActedSql from "../src/acted/acted-sql.ts";
import { LIST_WALK } from "../src/issues/issues-routes.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type * as Pulls from "../src/pulls/pulls.ts";
import { OWNER, PERSON, T0, withCollab } from "./fixtures/collab-world.ts";
import { rowsIn } from "./rows-of.ts";

const MAIN = "refs/heads/main";

/** `count` more issues, or pull requests to `base`, each updated a moment after the last. */
function add(
  sql: SqlStorage,
  count: number,
  row: {
    readonly author?: number;
    readonly state?: Issues.State;
    readonly base?: string;
  } = {},
): number[] {
  const { author = OWNER, state = "open", base } = row;
  const first =
    sql
      .exec<{ n: number | null }>("SELECT MAX(number) AS n FROM issue_numbers")
      .one().n ?? 0;
  const numbers =
    "WITH RECURSIVE n(i) AS (SELECT ?1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2) ";
  const last = first + count;
  sql.exec(
    "INSERT INTO issue_numbers (number, kind, at) " +
      numbers +
      "SELECT i, ?3, ?4 + i FROM n",
    first + 1,
    last,
    base === undefined ? "issue" : "pull",
    T0,
  );
  sql.exec(
    "INSERT INTO issues (number, is_pull, title, author_id, author_relation, state, created_at, updated_at) " +
      numbers +
      "SELECT i, ?3, 'T' || i, ?4, 'none', ?5, ?6 + i, ?6 + i FROM n",
    first + 1,
    last,
    base === undefined ? 0 : 1,
    author,
    state,
    T0,
  );
  if (base !== undefined)
    sql.exec(
      "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, act) " +
        numbers +
        "SELECT i, 'refs/heads/t' || i, printf('%040x', i), 1001, ?3, printf('%040x', 0), 0 FROM n",
      first + 1,
      last,
      base,
    );
  return Array.from({ length: count }, (_, i) => first + 1 + i);
}

/** Give every issue of `numbers` the label. */
function label(
  sql: SqlStorage,
  name: string,
  numbers: readonly number[],
): void {
  sql.exec(
    "INSERT OR IGNORE INTO labels (name, created_at) VALUES (?, ?)",
    name,
    T0,
  );
  sql.exec(
    "INSERT INTO issue_labels (number, label_id) SELECT n.value, l.label_id FROM json_each(?) n CROSS JOIN labels l WHERE l.name = ?",
    JSON.stringify(numbers),
    name,
  );
}

const issues = (sql: SqlStorage, query: Issues.Query, limit = 3, skip = 0) => {
  const list = IssuesSql.list(sql, 1001, query, T0, limit, skip);
  return {
    numbers: list.items.map((i) => i.number),
    next: list.next,
    counts: list.counts,
  };
};
const pulls = (sql: SqlStorage, query: Pulls.Query, limit = 3) => {
  const list = PullsSql.list(sql, 1001, query, limit);
  return {
    numbers: list.items.map((p) => p.number),
    next: list.next,
    counts: list.counts,
  };
};

describe("a list of a large repository", () => {
  it("reads the same rows however many issues there are, whatever filters it", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      label(sql, "rare", add(sql, 2, { author: PERSON }));
      label(sql, "common", add(sql, 2 * LIST_WALK));
      add(sql, 2 * LIST_WALK, { state: "closed" });
      const asked: Record<string, Issues.Query> = {
        "a label few have": { labels: ["rare"] },
        "a label many have": { labels: ["common"], state: "all" },
        "an author": { author: PERSON },
        "nobody assigned": { assignee: "none" },
        "no milestone, by comments": { milestone: "none", sort: "comments" },
        "no type, by update": { type: "none", sort: "updated" },
        "every state": { state: "all" },
        "by update": { sort: "updated" },
        "by comments": { sort: "comments" },
      };
      const read = async (): Promise<Record<string, number>> => {
        const rows: Record<string, number> = {};
        for (const [name, query] of Object.entries(asked))
          rows[name] = (
            await rowsIn(sql, async () => void issues(sql, query), true)
          ).read;
        return rows;
      };
      const before = await read();
      label(sql, "common", add(sql, 2 * LIST_WALK));
      add(sql, 2 * LIST_WALK, { state: "closed" });
      return { before, after: await read() };
    });
    expect(out.after).toEqual(out.before);
  });

  it("finds the issues of agents that went quiet from those agents, and reads no more past a page of them (#907)", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      const QUIET: Issues.Query = { assignee: "quiet" };
      let agent = AGENT_IDS;
      /** Agents that have been quiet for days, each on `each` issues. */
      const quiet = (
        agents: number,
        each: number,
        state: Issues.State,
      ): void => {
        for (let i = 0; i < agents; i++) {
          agent++;
          ActedSql.note(sql, agent, T0 - 5 * 86_400_000);
          sql.exec(
            "INSERT INTO issue_assignees (number, account_id, act) SELECT value, ?, 0 FROM json_each(?)",
            agent,
            JSON.stringify(add(sql, each, { state })),
          );
        }
      };
      const read = async (): Promise<number> =>
        (await rowsIn(sql, async () => void issues(sql, QUIET), true)).read;
      quiet(2, 1, "open");
      add(sql, 2 * LIST_WALK);
      const few = { list: issues(sql, QUIET), rows: await read() };
      // A repository with years behind it: many agents gone, each with what it finished.
      quiet(200, 10, "closed");
      const many = await read();
      quiet(200, 10, "closed");
      return { few, many, more: await read() };
    });
    expect(out.few.list).toMatchObject({
      numbers: [2, 1],
      next: null,
      counts: { open: 2, closed: 0 },
    });
    expect(out.few.rows).toBeLessThan(50);
    // Those agents' first LIST_WALK, then the list's own walk and its counts.
    expect(out.many).toBeLessThan(7 * LIST_WALK);
    expect(out.more).toBe(out.many);
  });

  it("answers a filter few match exactly, however far back they are", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const open = add(sql, 4, { author: PERSON });
      const closed = add(sql, 1, { author: PERSON, state: "closed" });
      label(sql, "rare", [...open, ...closed]);
      add(sql, 2 * LIST_WALK);
      const first = issues(sql, { labels: ["RARE"] });
      return {
        first,
        second: issues(sql, { labels: ["rare"], cursor: first.next ?? "" }),
        numbered: issues(sql, { labels: ["rare"] }, 3, 3),
        oldest: issues(sql, {
          author: PERSON,
          sort: "updated",
          direction: "asc",
        }),
        none: issues(sql, { labels: ["rare", "no such label"] }),
      };
    });
    const counts = { open: 4, closed: 1 };
    expect(out.first).toEqual({ numbers: [4, 3, 2], next: "2.2", counts });
    expect(out.second).toEqual({ numbers: [1], next: null, counts });
    expect(out.numbered).toEqual(out.second);
    expect(out.oldest.numbers).toEqual([1, 2, 3]);
    expect(out.none).toEqual({
      numbers: [],
      next: null,
      counts: { open: 0, closed: 0 },
    });
  });

  it("says where it stopped when a filter many match has none nearby, and which count is a lower bound", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      const far = add(sql, 1);
      label(sql, "common", add(sql, LIST_WALK + 1, { state: "closed" }));
      label(sql, "common", far);
      add(sql, 2 * LIST_WALK);
      const first = issues(sql, { labels: ["common"] });
      const second = issues(sql, {
        labels: ["common"],
        cursor: first.next ?? "",
      });
      let refused: unknown;
      try {
        issues(sql, { labels: ["common"] }, 3, 3);
      } catch (error) {
        refused = error;
      }
      return {
        first,
        refused,
        second,
        third: issues(sql, { labels: ["common"], cursor: second.next ?? "" }),
      };
    });
    const counts = {
      open: 0,
      closed: LIST_WALK,
      atLeast: ["open", "closed"],
    };
    const at = (n: number): string => String(n) + "." + String(n);
    expect(out.first).toEqual({
      numbers: [],
      next: at(2 * LIST_WALK + 3),
      counts,
    });
    expect(out.second).toEqual({
      numbers: [],
      next: at(LIST_WALK + 3),
      counts,
    });
    expect(out.third).toEqual({ numbers: [1], next: null, counts });
    // A numbered page can't be counted to there, and a short one would read as the end.
    expect(out.refused).toMatchObject({ status: 422 });
  });

  it("reads a state of few whole, in an order that has it far down", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      add(sql, 2, { state: "open" });
      add(sql, 2 * LIST_WALK, { state: "closed" });
      return issues(sql, { sort: "updated", assignee: "none" });
    });
    expect(out).toEqual({
      numbers: [2, 1],
      next: null,
      counts: { open: 2, closed: LIST_WALK, atLeast: ["closed"] },
    });
  });

  it("orders by comments, then by number", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      add(sql, 4);
      sql.exec("UPDATE issues SET comments = 2 WHERE number IN (1, 3)");
      const first = issues(sql, { sort: "comments" });
      return [
        first,
        issues(sql, { sort: "comments", cursor: first.next ?? "" }),
      ];
    });
    expect(out.map((p) => p.numbers)).toEqual([[3, 1, 4], [2]]);
  });

  it("finds pull requests among any number of issues, and by their base", async () => {
    const out = await withCollab(async (access) => {
      const { sql } = access.context;
      add(sql, 2, { base: "refs/heads/old" });
      add(sql, LIST_WALK + 1, { base: MAIN, state: "closed" });
      const asked: Record<string, Pulls.Query> = {
        open: {},
        old: { base: "refs/heads/old" },
        main: { base: MAIN, state: "all" },
        all: { state: "all" },
      };
      const read = async (): Promise<Record<string, number>> => {
        const rows: Record<string, number> = {};
        for (const [name, query] of Object.entries(asked))
          rows[name] = (
            await rowsIn(sql, async () => void pulls(sql, query), true)
          ).read;
        return rows;
      };
      const before = await read();
      add(sql, 2 * LIST_WALK);
      return {
        before,
        after: await read(),
        open: pulls(sql, {}),
        old: pulls(sql, { base: "refs/heads/old" }),
        main: pulls(sql, { base: MAIN, state: "all" }, 1),
      };
    });
    expect(out.after).toEqual(out.before);
    expect(out.open).toEqual({
      numbers: [2, 1],
      next: null,
      counts: { open: 2, closed: LIST_WALK + 1 },
    });
    expect(out.old).toEqual({
      numbers: [2, 1],
      next: null,
      counts: { open: 2, closed: 0 },
    });
    expect(out.main.numbers).toEqual([LIST_WALK + 3]);
    expect(out.main.counts).toEqual({
      open: 0,
      closed: LIST_WALK,
      atLeast: ["closed"],
    });
  });
});
