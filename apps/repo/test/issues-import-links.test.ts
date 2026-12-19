// POST /issues/import/links (issues-import-links.ts) over real DO SQL: the paths to issue files in
// what was written here become references, a page a call.
import { describe, expect, it } from "vitest";
import * as IssuesImportLinks from "../src/issues/issues-import-links.ts";
import * as IssuesImportLinksSql from "../src/issues/issues-import-links-sql.ts";
import * as Parse from "../src/issues/issues-parse.ts";
import type * as Repo from "../src/repo/repo.ts";
import type * as Said from "../src/said/said.ts";
import * as SaidSql from "../src/said/said-sql.ts";
import type * as StatusLinks from "../src/tenant/status/status-links.ts";
import { AGENT, OWNER, T0, withCollab } from "./fixtures/collab-world.ts";

const HOME = 55;
const OTHER_HOME = 56;
const ELSEWHERE = { repoId: 909, repo: "acme/else", path: "issues/x.md" };

interface Asked extends StatusLinks.Linking {
  readonly homeId: number;
}

/** `access`, its owner's login known and its agents' homes answering `home` for what they're asked. */
function linking(
  access: Repo.ContextAccess,
  asked: Asked[] = [],
  home: (a: Asked) => readonly StatusLinks.Linked[] = () => [],
): Repo.ContextAccess {
  const { context } = access;
  const { ports } = context;
  return {
    ...access,
    context: {
      ...context,
      ports: {
        ...ports,
        directory: {
          ...ports.directory,
          codeOwners: async () => ({
            owner: { login: "acme", organization: false },
            ids: new Map(),
          }),
        },
        tenant: {
          ...ports.tenant,
          linkStatuses: async (homeId, body) => {
            const a = { homeId, ...body };
            asked.push(a);
            return home(a);
          },
        },
      },
    },
  };
}

/** The issue files a.md and b.md, numbered 1 and 2, and the issue and the pull request 3 and 4. */
function written(access: Repo.ContextAccess, bodies: readonly string[]): void {
  const { sql } = access.context;
  for (const path of ["issues/a.md", "issues/b.md"])
    sql.exec(
      "INSERT INTO issue_numbers (kind, path, at) VALUES ('file', ?, 1)",
      path,
    );
  bodies.forEach((body, i) => {
    sql.exec(
      "INSERT INTO issue_numbers (number, kind, at) VALUES (?, ?, 1)",
      3 + i,
      i === 1 ? "pull" : "issue",
    );
    sql.exec(
      "INSERT INTO issues (number, is_pull, title, body, author_id, author_relation, created_at, updated_at) " +
        "VALUES (?, ?, 'One', ?, ?, 'owner', 1, 1)",
      3 + i,
      i === 1 ? 1 : 0,
      body,
      OWNER,
    );
  });
}

/** Every call until it says done, and how many texts they changed. */
async function all(access: Repo.ContextAccess): Promise<number> {
  let changed = 0;
  let from: IssuesImportLinksSql.From | null = IssuesImportLinksSql.START;
  while (from !== null) {
    const page: IssuesImportLinksSql.Links = await IssuesImportLinks.link(
      access,
      from,
      T0,
    );
    changed += page.changed;
    from = page.next;
  }
  return changed;
}

const said = (statusId: number, over: Partial<Said.Def>): Said.Def => ({
  homeId: HOME,
  statusId,
  at: statusId,
  text: "",
  issue: null,
  first: null,
  ...over,
});

const keep = (access: Repo.ContextAccess, def: Said.Def): void => {
  SaidSql.insert(access.context.sql, AGENT, def, {
    names: [],
    visibility: "public",
  });
};

const kept = (
  access: Repo.ContextAccess,
  statusId: number,
  homeId = HOME,
): unknown => SaidSql.select(access.context.sql, { homeId, statusId })?.said;

describe("the paths to issue files, once they're issues", () => {
  it("become references in descriptions, comments and reviews, with nothing marked as edited", async () => {
    await withCollab(async (world) => {
      const access = linking(world);
      const { sql } = access.context;
      written(access, ["After issues/a.md", "Does [the rest](/issues/b.md)"]);
      sql.exec(
        "INSERT INTO issue_comments (number, author_id, author_relation, body, created_at) " +
          "VALUES (4, 1, 'owner', 'See issues/a/2026-12-14-note.md', 1)",
      );
      sql.exec(
        "INSERT INTO reviews (review_id, number, author_id, author_relation, act, state, body, revision, commit_oid, submitted_at, updated_at) " +
          "VALUES (1, 4, 1, 'owner', 0, 'COMMENTED', 'acme/collab:issues/b.md, not issues/c.md', 1, 'c', 1, 1)".replace(
            "acme/collab",
            "acme/" + access.context.entity.name,
          ),
      );
      expect(await all(access)).toBe(4);
      const texts = (table: string): unknown =>
        sql.exec("SELECT body, version, updated_at FROM " + table).toArray();
      expect(texts("issues")).toEqual([
        { body: "After #1", version: 2, updated_at: 1 },
        // Its comment and its review moved it on too.
        { body: "Does the rest (#2)", version: 4, updated_at: 1 },
      ]);
      expect(texts("issue_comments")).toEqual([
        { body: "See #1", version: 2, updated_at: null },
      ]);
      expect(texts("reviews")).toEqual([
        {
          body: "acme/" + access.context.entity.name + "#2, not issues/c.md",
          version: 2,
          updated_at: 1,
        },
      ]);
      expect(await all(access)).toBe(0);
    });
  });

  it("are read a page a call", async () => {
    await withCollab(async (world) => {
      const access = linking(world);
      written(
        access,
        Array.from({ length: 101 }, () => "On issues/a.md"),
      );
      const first = await IssuesImportLinks.link(
        access,
        IssuesImportLinksSql.START,
        T0,
      );
      expect(first).toEqual({
        changed: 100,
        next: { part: "issues", after: 102 },
      });
      if (first.next === null) throw new Error("no next page");
      expect(await IssuesImportLinks.link(access, first.next, T0)).toEqual({
        changed: 1,
        next: { part: "comments", after: 0 },
      });
    });
  });

  it("become references in statuses, as their home has them, one home a call", async () => {
    await withCollab(async (world) => {
      const asked: Asked[] = [];
      const name = "acme/" + world.context.entity.name;
      const { repoId } = world.context.entity;
      // The home has had another repository's paths made references already.
      const access = linking(world, asked, ({ ids }) =>
        ids.map((id) =>
          id === 2
            ? {
                id,
                text: `On acme/else#9, then ${name}#2`,
                issue: { repoId: 909, repo: "acme/else", number: 9 },
              }
            : {
                id,
                text: `From home ${name}#1`,
                issue: { repoId, repo: name, number: 1 },
              },
        ),
      );
      written(access, []);
      keep(
        access,
        said(1, { text: "On issues/a.md", issue: { path: "issues/a.md" } }),
      );
      keep(
        access,
        said(2, {
          text: `On acme/else:issues/x.md, then ${name}:issues/b.md`,
          issue: { path: "issues/b.md" },
          first: ELSEWHERE,
        }),
      );
      keep(access, said(3, { text: "Reading", issue: { number: 1 } }));
      keep(
        access,
        said(1, {
          homeId: OTHER_HOME,
          text: "On issues/b.md",
          issue: { number: 2 },
        }),
      );
      const from = { part: "statuses", after: 0 } as const;
      const first = await IssuesImportLinks.link(access, from, T0);
      expect(first).toEqual({
        changed: 2,
        next: { part: "statuses", after: 3 },
      });
      expect(asked).toEqual([
        {
          homeId: HOME,
          repoId,
          repo: name,
          ids: [1, 2],
          numbers: { "issues/a.md": 1, "issues/b.md": 2 },
        },
      ]);
      expect(kept(access, 1)).toMatchObject({
        text: `From home ${name}#1`,
        issue: { number: 1 },
        first: null,
      });
      expect(kept(access, 2)).toMatchObject({
        text: `On acme/else#9, then ${name}#2`,
        issue: { number: 2 },
        first: { repoId: 909, repo: "acme/else", number: 9 },
      });
      if (first.next === null) throw new Error("no next page");
      expect(await IssuesImportLinks.link(access, first.next, T0)).toEqual({
        changed: 1,
        next: null,
      });
      expect(asked.at(-1)?.homeId).toBe(OTHER_HOME);
    });
  });

  it("become references in a status whose home is gone, and never bring back a removed one's words", async () => {
    await withCollab(async (world) => {
      const name = "acme/" + world.context.entity.name;
      const access = linking(world, [], () => {
        // Removed while its home was asked.
        SaidSql.remove(
          world.context.sql,
          { homeId: HOME, statusId: 2 },
          AGENT,
          { by: OWNER, at: 9 },
        );
        return [];
      });
      written(access, []);
      for (const id of [1, 2])
        keep(
          access,
          said(id, { text: "On issues/a.md", issue: { path: "issues/a.md" } }),
        );
      await all(access);
      expect(kept(access, 1)).toMatchObject({
        text: `On ${name}#1`,
        issue: { number: 1 },
      });
      expect(kept(access, 2)).toMatchObject({ text: "", issue: { number: 1 } });
    });
  });
});

describe("where a call starts", () => {
  it("is the last answer's next, or the beginning", () => {
    const { START } = IssuesImportLinksSql;
    expect(Parse.parseImportLinks(null)).toEqual(START);
    expect(Parse.parseImportLinks({})).toEqual(START);
    const next = { part: "statuses", after: 7 };
    expect(Parse.parseImportLinks(next)).toEqual(next);
    for (const bad of [{ part: "messages", after: 0 }, { part: "issues" }])
      expect(() => Parse.parseImportLinks(bad)).toThrow("next");
  });
});
