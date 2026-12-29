import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  primaryReads,
  reads,
  type D1Like,
  type D1StatementLike,
  type Reads,
} from "../src/d1.ts";
import {
  linkChoices,
  listAfter,
  listCursor,
  listedProjects,
  projectsByIds,
  projectsNamed,
  seenAlone,
  seenAt,
  SHARED_EACH,
  SHARED_OWNERS,
  SHARED_SQL,
  sharedProjects,
  teamProjects,
  type InsideOwner,
  NEWEST_NUMBER,
  ownerTemplates,
  type ListQuery,
  type ListScope,
  type ProjectsSeen,
} from "../src/project-reads.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import {
  setDeleted,
  setListing,
  setProject,
  type ProjectListing,
} from "../src/projects.ts";
import { listedAnswer, type ListedRow } from "./fixtures/listed-fake.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

// Repository 10 has Projects linked from acme (3, an org: two public, one private, one closed) and
// from bob (4: one private); repository 11 has one of its own. Ids and numbers per owner.
function fresh(): Reads {
  return reads(seeded());
}

function seeded(): SqliteD1 {
  const d1 = new SqliteD1();
  assert.equal(d1.migrate(MIGRATIONS), DIRECTORY_MIGRATIONS.length);
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
      "(3, 'acme', 'acme', 'Organization', 1), (4, 'bob', 'bob', 'User', 1);" +
      "INSERT INTO projects (id, owner_id, number, title, title_lc, public, closed, short_description, created_at, updated_at) VALUES " +
      "(1, 3, 1, 'Roadmap', 'roadmap', 1, 0, 'What ships when', 1, 500), " +
      "(2, 3, 2, 'Launch', 'launch', 1, 0, NULL, 1, 700), " +
      "(3, 3, 3, 'Secret plans', 'secret plans', 0, 0, NULL, 1, 900), " +
      "(4, 3, 4, 'Old road', 'old road', 1, 1, NULL, 1, 800), " +
      "(5, 4, 1, 'Bob road', 'bob road', 0, 0, NULL, 1, 600), " +
      "(6, 3, 5, 'Elsewhere', 'elsewhere', 1, 0, NULL, 1, 999);" +
      "INSERT INTO project_links (project_id, repo_id, at) VALUES (1, 10, 1), (2, 10, 1), (3, 10, 1), (4, 10, 1), (5, 10, 1), (6, 11, 1);",
  );
  return d1;
}

/** An owner of acme (3), who sees all of its Projects. */
const OWNS: InsideOwner = {
  ownerId: 3,
  all: true,
  teams: [],
};
/** A member of acme, in its team 7, whom a Project may name; what they were given at 50 or before has ended. */
const member = (
  id: number,
  teams: readonly number[] = [],
  since = 50,
): ProjectsSeen => ({
  viewerId: id,
  insideOf: { ownerId: 3, all: false, teams },
  named: { ownerId: 3, accountId: id, since },
});
/** Somebody outside acme whom a Project of its may name: a person of their own, or another owner's agent. */
const outsider = (id: number, since = 0): ProjectsSeen => ({
  viewerId: id,
  insideOf: undefined,
  named: { ownerId: 3, accountId: id, since },
});
const stranger = seenAlone(undefined);
const all: ListQuery = {
  query: "",
  closed: false,
  first: 30,
  after: undefined,
};

void describe("Projects a file names", () => {
  void it("come back in its order, in any case, without one that isn't there or is named twice", async () => {
    const got = await projectsNamed(
      fresh(),
      [
        { owner: "Acme", number: 2 },
        { owner: "acme", number: 1 },
        { owner: "acme", number: 99 },
        { owner: "acme", number: 2 },
        { owner: "nobody", number: 1 },
      ],
      stranger,
    );
    assert.deepEqual(
      got.map((p) => p.title),
      ["Launch", "Roadmap"],
    );
    assert.deepEqual(await projectsNamed(fresh(), [], stranger), []);
  });
});

void describe("a repository's linked Projects", () => {
  void it("lists the open ones a stranger may see, recently updated first, with both counts", async () => {
    const page = await listedProjects(fresh(), { repo: 10 }, stranger, all);
    assert.deepEqual(
      page.projects.map((p) => p.title),
      ["Launch", "Roadmap"],
    );
    assert.equal(page.open, 2);
    assert.equal(page.closed, 1);
    assert.equal(page.next, undefined);
    const roadmap = page.projects[1];
    assert.ok(roadmap !== undefined);
    assert.equal(roadmap.shortDescription, "What ships when");
    assert.equal(roadmap.ownerLogin, "acme");
  });

  void it("shows private ones to their owner's people and to their own owner", async () => {
    const r = fresh();
    const inside = await listedProjects(
      r,
      { repo: 10 },
      { viewerId: undefined, insideOf: OWNS, named: undefined },
      all,
    );
    assert.deepEqual(
      inside.projects.map((p) => p.title),
      ["Secret plans", "Launch", "Roadmap"],
    );
    const bob = await listedProjects(r, { repo: 10 }, seenAlone(4), all);
    assert.deepEqual(
      bob.projects.map((p) => p.title),
      ["Launch", "Bob road", "Roadmap"],
    );
    assert.equal(bob.open, 3);
  });

  void it("lists the closed ones, and searches titles in any case", async () => {
    const r = fresh();
    const closed = await listedProjects(r, { repo: 10 }, stranger, {
      ...all,
      closed: true,
    });
    assert.deepEqual(
      closed.projects.map((p) => p.title),
      ["Old road"],
    );
    const road = await listedProjects(r, { repo: 10 }, stranger, {
      ...all,
      query: "ROAD",
    });
    assert.deepEqual(
      road.projects.map((p) => p.title),
      ["Roadmap"],
    );
    assert.equal(road.open, 1);
    assert.equal(road.closed, 1);
    const none = await listedProjects(r, { repo: 10 }, stranger, {
      ...all,
      query: "100%_",
    });
    assert.equal(none.projects.length + none.open + none.closed, 0);
  });

  void it("pages by its cursor", async () => {
    const r = fresh();
    const seen = { viewerId: 4, insideOf: OWNS, named: undefined };
    const one = await listedProjects(r, { repo: 10 }, seen, {
      ...all,
      first: 2,
    });
    assert.deepEqual(
      one.projects.map((p) => p.title),
      ["Secret plans", "Launch"],
    );
    assert.equal(one.next, 2);
    const two = await listedProjects(r, { repo: 10 }, seen, {
      ...all,
      first: 2,
      after: one.next,
    });
    assert.deepEqual(
      two.projects.map((p) => p.title),
      ["Bob road", "Roadmap"],
    );
    assert.equal(two.next, undefined);
  });
});

void describe("an owner's Projects", () => {
  void it("lists the owner's own, whatever they're linked to, with both counts", async () => {
    const r = fresh();
    const page = await listedProjects(r, { owner: 3 }, stranger, all);
    assert.deepEqual(
      page.projects.map((p) => p.title),
      ["Elsewhere", "Launch", "Roadmap"],
    );
    assert.equal(page.open, 3);
    assert.equal(page.closed, 1);
    const inside = await listedProjects(
      r,
      { owner: 3 },
      { viewerId: 4, insideOf: OWNS, named: undefined },
      { ...all, visibility: "private" },
    );
    assert.deepEqual(
      inside.projects.map((p) => p.title),
      ["Secret plans"],
    );
    const pub = await listedProjects(
      r,
      { owner: 3 },
      { viewerId: 4, insideOf: OWNS, named: undefined },
      { ...all, visibility: "public" },
    );
    assert.equal(pub.open, 3);
  });

  void it("sorts by title, by creation and by least recently updated, and pages in each order", async () => {
    const r = fresh();
    const seen = { viewerId: undefined, insideOf: OWNS, named: undefined };
    const titles = async (
      sort: Parameters<typeof listedProjects>[3]["sort"],
    ) => {
      const out: string[] = [];
      let after: Parameters<typeof listedProjects>[3]["after"];
      for (let i = 0; i < 5; i++) {
        const page = await listedProjects(r, { owner: 3 }, seen, {
          ...all,
          sort,
          first: 1,
          after,
        });
        out.push(...page.projects.map((p) => p.title));
        if (page.next === undefined) break;
        after = page.next;
      }
      return out;
    };
    assert.deepEqual(await titles({ by: "title", dir: "asc" }), [
      "Elsewhere",
      "Launch",
      "Roadmap",
      "Secret plans",
    ]);
    assert.deepEqual(await titles({ by: "title", dir: "desc" }), [
      "Secret plans",
      "Roadmap",
      "Launch",
      "Elsewhere",
    ]);
    // Created together: the id breaks the tie, the same way each page.
    assert.deepEqual(await titles({ by: "created", dir: "desc" }), [
      "Elsewhere",
      "Secret plans",
      "Launch",
      "Roadmap",
    ]);
    assert.deepEqual(await titles({ by: "updated", dir: "asc" }), [
      "Roadmap",
      "Launch",
      "Secret plans",
      "Elsewhere",
    ]);
  });
});

void describe("what Link a project offers", () => {
  const repo = { id: 10, ownerId: 3 };
  const inside = { viewerId: undefined, insideOf: OWNS, named: undefined };
  const found = async (
    r: Reads,
    seen: Parameters<typeof linkChoices>[2],
    query = "",
    first = 30,
  ) => {
    const { projects, more } = await linkChoices(r, repo, seen, {
      query,
      first,
    });
    return {
      titles: projects.map((p) => (p.linked ? "* " : "") + p.title),
      more,
    };
  };

  void it("the linked ones first, closed ones too, then the owner's other open ones", async () => {
    assert.deepEqual(await found(fresh(), inside), {
      titles: [
        "* Secret plans",
        "* Old road",
        "* Launch",
        "* Roadmap",
        "Elsewhere",
      ],
      more: false,
    });
  });

  void it("never a private one the caller can't see, linked or not", async () => {
    assert.deepEqual((await found(fresh(), stranger)).titles, [
      "* Old road",
      "* Launch",
      "* Roadmap",
      "Elsewhere",
    ]);
  });

  void it("by title, and says when there are more", async () => {
    const r = fresh();
    assert.deepEqual((await found(r, inside, "ELSE")).titles, ["Elsewhere"]);
    assert.deepEqual(await found(r, inside, "", 2), {
      titles: ["* Secret plans", "* Old road"],
      more: true,
    });
  });
});

void describe("an organization's templates", () => {
  void it("are its open ones the caller may see, by title; is:template lists them, closed ones too", async () => {
    const d1 = new SqliteD1();
    d1.migrate(MIGRATIONS);
    d1.db.exec(
      "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (3, 'acme', 'acme', 'Organization', 1);" +
        "INSERT INTO projects (id, owner_id, number, title, title_lc, public, closed, template, created_at, updated_at) VALUES " +
        "(1, 3, 1, 'Release', 'release', 1, 0, 1, 1, 1), " +
        "(2, 3, 2, 'Bug bash', 'bug bash', 0, 0, 1, 1, 2), " +
        "(3, 3, 3, 'Old way', 'old way', 1, 1, 1, 1, 3), " +
        "(4, 3, 4, 'Roadmap', 'roadmap', 1, 0, 0, 1, 4);",
    );
    const r = reads(d1);
    const inside = { viewerId: 9, insideOf: OWNS, named: undefined };
    const titles = (ps: readonly { readonly title: string }[]) =>
      ps.map((p) => p.title);
    assert.deepEqual(titles(await ownerTemplates(r, 3, inside)), [
      "Bug bash",
      "Release",
    ]);
    assert.deepEqual(titles(await ownerTemplates(r, 3, stranger)), ["Release"]);
    const listed = await listedProjects(r, { owner: 3 }, inside, {
      ...all,
      template: true,
    });
    assert.deepEqual(titles(listed.projects), ["Bug bash", "Release"]);
    assert.deepEqual([listed.open, listed.closed], [2, 1]);
    assert.equal(listed.projects[0]?.template, true);
  });
});
void describe("the API's lists: open and closed in one, in number order", () => {
  const both: ListQuery = { ...all, closed: undefined, sort: NEWEST_NUMBER };
  const numbers = async (
    r: Reads,
    scope: ListScope,
    seen: ProjectsSeen,
    q: ListQuery,
  ) => {
    const out: number[] = [];
    let after: number | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await listedProjects(r, scope, seen, { ...q, after });
      out.push(...page.projects.map((p) => p.number));
      if (page.next === undefined) break;
      after = page.next;
    }
    return out;
  };

  void it("lists open and closed together, with both counts", async () => {
    const page = await listedProjects(fresh(), { owner: 3 }, stranger, both);
    assert.deepEqual(
      page.projects.map((p) => [p.number, p.closed]),
      [
        [5, false],
        [4, true],
        [2, false],
        [1, false],
      ],
    );
    assert.equal(page.open, 3);
    assert.equal(page.closed, 1);
    assert.equal(page.next, undefined);
  });

  void it("goes by number either way, and by title, paging with nothing repeated or lost", async () => {
    const r = fresh();
    const inside = { viewerId: undefined, insideOf: OWNS, named: undefined };
    assert.deepEqual(
      await numbers(r, { owner: 3 }, inside, { ...both, first: 2 }),
      [5, 4, 3, 2, 1],
    );
    assert.deepEqual(
      await numbers(r, { owner: 3 }, inside, {
        ...both,
        first: 2,
        sort: { by: "number", dir: "asc" },
      }),
      [1, 2, 3, 4, 5],
    );
    assert.deepEqual(
      await numbers(r, { owner: 3 }, inside, {
        ...both,
        first: 3,
        sort: { by: "title", dir: "asc" },
      }),
      // Elsewhere, Launch, Old road, Roadmap, Secret plans.
      [5, 2, 4, 1, 3],
    );
    // A repository's mixes owners: bob's 1 beside acme's, the id breaking the tie.
    assert.deepEqual(
      await numbers(
        r,
        { repo: 10 },
        { viewerId: 4, insideOf: OWNS, named: undefined },
        {
          ...both,
          first: 1,
          sort: { by: "number", dir: "desc" },
        },
      ),
      [4, 3, 2, 1, 1],
    );
  });

  void it("hides a private one from a stranger and shows it to its owner's people", async () => {
    const r = fresh();
    const seen = await numbers(r, { owner: 3 }, stranger, both);
    assert.deepEqual(seen, [5, 4, 2, 1]);
    assert.deepEqual(await numbers(r, { owner: 4 }, stranger, both), []);
    assert.deepEqual(await numbers(r, { owner: 4 }, seenAlone(4), both), [1]);
  });

  void it("walks its order's index for an owner's page in any order, seeking to the cursor", async () => {
    const d1 = seeded();
    const plan = (sql: string): string =>
      d1.db
        .prepare("EXPLAIN QUERY PLAN " + sql)
        .all()
        .map((row) => String(row["detail"]))
        .join("\n");
    const statements: string[] = [];
    const spy: D1Like = {
      withSession: () => {
        const session = d1.withSession();
        return {
          ...session,
          prepare: (sql: string) => {
            statements.push(sql);
            return session.prepare(sql);
          },
        };
      },
    };
    const orders = [
      ["number", /projects_owner_number \(owner_id=\? AND number<\?\)/],
      ["updated", /projects_owner_updated \(owner_id=\? AND updated_at<\?\)/],
      ["created", /projects_owner_created \(owner_id=\? AND created_at<\?\)/],
      ["title", /projects_owner_title \(owner_id=\? AND title_lc<\?\)/],
    ] as const;
    for (const [by, index] of orders) {
      statements.length = 0;
      await listedProjects(reads(spy), { owner: 3 }, stranger, {
        ...both,
        sort: { by, dir: "desc" },
        after: 4,
      });
      const [counted, paged] = statements;
      assert.ok(counted !== undefined && paged !== undefined);
      assert.match(plan(paged), index, by);
      assert.doesNotMatch(plan(paged), /TEMP B-TREE/, by);
      // The counts are one aggregate row: no GROUP BY's b-tree.
      assert.doesNotMatch(plan(counted), /TEMP B-TREE/);
    }
  });

  void it("keeps an owner's counts on one row through every kind of change", async () => {
    const d1 = seeded();
    const r = reads(d1);
    const callers: ProjectsSeen[] = [
      stranger,
      seenAlone(4),
      { viewerId: 7, insideOf: OWNS, named: undefined },
      member(7),
      member(7, [7, 8]),
      member(8, [7], 10),
      outsider(7),
      outsider(8, 10),
    ];
    const agrees = async (when: string) => {
      for (const owner of [3, 4, 5])
        for (const seen of callers)
          for (const visibility of [undefined, "public", "private"] as const) {
            const counted = d1.db
              .prepare(
                "SELECT count(*) AS n, coalesce(sum(closed), 0) AS closed FROM projects " +
                  "WHERE owner_id = ?1 AND (public = 1 OR owner_id = ?2 OR (owner_id = ?3 AND (?4 = 1 OR members_read IS 1" +
                  " OR EXISTS (SELECT 1 FROM project_teams t WHERE t.project_id = projects.id AND t.team_id IN (SELECT value FROM json_each(?5)))))" +
                  " OR (owner_id = ?8 AND EXISTS (SELECT 1 FROM project_people x WHERE x.project_id = projects.id AND x.account_id = ?6 AND x.given_at > ?7)))" +
                  (visibility === "public"
                    ? " AND public = 1"
                    : visibility === "private"
                      ? " AND public = 0"
                      : ""),
              )
              .get(
                owner,
                seen.viewerId ?? null,
                seen.insideOf?.ownerId ?? null,
                seen.insideOf?.all === true ? 1 : 0,
                JSON.stringify(seen.insideOf?.teams ?? []),
                seen.named?.accountId ?? null,
                seen.named?.since ?? null,
                seen.named?.ownerId ?? null,
              );
            const page = await listedProjects(r, { owner }, seen, {
              ...both,
              visibility,
            });
            const n = Number(counted?.["n"]);
            const closed = Number(counted?.["closed"]);
            assert.deepEqual(
              { open: page.open, closed: page.closed },
              { open: n - closed, closed },
              `${when}: owner ${owner}, ${JSON.stringify(seen)}, ${visibility}`,
            );
          }
    };
    await agrees("as migrated");
    d1.db.exec(
      "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (5, 'cy', 'cy', 'User', 1);" +
        "INSERT INTO projects (id, owner_id, number, title, title_lc, public, closed, created_at, updated_at) VALUES " +
        "(7, 5, 1, 'New', 'new', 1, 1, 2, 2), (8, 3, 6, 'Hidden', 'hidden', 0, 1, 2, 2);",
    );
    await agrees("created");
    d1.db.exec("UPDATE projects SET closed = 1 WHERE id = 3");
    await agrees("closed");
    d1.db.exec("UPDATE projects SET closed = 0 WHERE id = 4");
    await agrees("reopened");
    d1.db.exec("UPDATE projects SET public = 1 WHERE id = 8");
    await agrees("made public");
    d1.db.exec("UPDATE projects SET public = 0, closed = 1 WHERE id = 1");
    await agrees("made private and closed at once");
    d1.db.exec("UPDATE projects SET owner_id = 4, number = 9 WHERE id = 2");
    await agrees("moved to another owner");
    d1.db.exec(
      "UPDATE projects SET title = 'Renamed', title_lc = 'renamed' WHERE id = 6",
    );
    await agrees("renamed");
    d1.db.exec("DELETE FROM projects WHERE id IN (3, 7)");
    await agrees("deleted");
    // What a Project tells of its base role, its teams and its people: never told, open, closed, and back.
    d1.db.exec(
      "INSERT INTO projects (id, owner_id, number, title, title_lc, public, closed, created_at, updated_at) VALUES " +
        "(20, 3, 20, 'A', 'a', 0, 0, 2, 2), (21, 3, 21, 'B', 'b', 0, 1, 2, 2), (22, 3, 22, 'C', 'c', 0, 0, 2, 2);",
    );
    await agrees("made, and never told");
    d1.db.exec("UPDATE projects SET members_read = 1 WHERE id IN (20, 21, 5)");
    await agrees("told: open to members");
    d1.db.exec(
      "UPDATE projects SET members_read = 0 WHERE id IN (21, 22);" +
        "INSERT INTO project_teams (owner_id, team_id, project_id, role) VALUES (3, 7, 21, 'read'), (3, 8, 21, 'read'), (3, 7, 20, 'read');" +
        "INSERT INTO project_people (account_id, owner_id, project_id, given_at) VALUES (7, 3, 21, 60), (8, 3, 22, 50), (7, 3, 22, 50);",
    );
    await agrees("closed to members, but for some, one of them twice over");
    d1.db.exec("UPDATE projects SET closed = 1, public = 1 WHERE id = 22");
    await agrees("closed and made public at once");
    d1.db.exec("UPDATE projects SET members_read = NULL");
    await agrees("forgotten");
    d1.db.exec("DELETE FROM projects WHERE id IN (20, 21, 22)");
    await agrees("deleted with roles left behind");
  });

  void it("reads one row for an owner's counts, and searches still count what they match", async () => {
    const d1 = seeded();
    const statements: string[] = [];
    const spy: D1Like = {
      withSession: () => {
        const session = d1.withSession();
        return {
          ...session,
          prepare: (sql: string) => {
            statements.push(sql);
            return session.prepare(sql);
          },
        };
      },
    };
    await listedProjects(reads(spy), { owner: 3 }, stranger, both);
    assert.match(
      statements[0] ?? "",
      /FROM project_counts WHERE owner_id = \?/,
    );
    statements.length = 0;
    const found = await listedProjects(reads(spy), { owner: 3 }, stranger, {
      ...both,
      query: "road",
    });
    assert.match(statements[0] ?? "", /count\(\*\)/);
    assert.deepEqual(
      { open: found.open, closed: found.closed },
      { open: 1, closed: 1 },
    );
  });

  void it("counts what only a member was given by the Projects given, not by the owner's", async () => {
    const d1 = seeded();
    const statements: string[] = [];
    const spy: D1Like = {
      withSession: () => {
        const session = d1.withSession();
        return {
          ...session,
          prepare: (sql: string) => {
            statements.push(sql);
            return session.prepare(sql);
          },
        };
      },
    };
    await listedProjects(reads(spy), { owner: 3 }, member(4, [7]), both);
    const plan = d1.db
      .prepare("EXPLAIN QUERY PLAN " + (statements[0] ?? ""))
      .all()
      .map((row) => String(row["detail"]))
      .join("\n");
    assert.match(plan, /SEARCH p USING INTEGER PRIMARY KEY/);
    assert.match(plan, /SEARCH c USING INTEGER PRIMARY KEY/);
    assert.doesNotMatch(plan, /projects_owner|SCAN p\b/);
  });

  void it("names a page by an opaque cursor, and refuses anything else", () => {
    const c = listCursor(1234);
    assert.doesNotMatch(c, /^\d+$/);
    assert.equal(listAfter(c), 1234);
    // A Project's number isn't one.
    assert.equal(listAfter("7"), "invalid");
    assert.equal(listAfter("not a cursor!"), "invalid");
    assert.equal(listAfter(btoa("I0")), "invalid");
  });
});

void describe("the fakes' listedProjects (fixtures/listed-fake.ts)", () => {
  void it("answers as SQLite does, for each scope, caller, order, state and cursor", async () => {
    const d1 = seeded();
    d1.db.exec(
      "UPDATE projects SET members_read = 0 WHERE id = 3;" +
        "INSERT INTO projects (id, owner_id, number, title, title_lc, public, closed, members_read, created_at, updated_at) VALUES " +
        "(9, 3, 9, 'Open plans', 'open plans', 0, 0, 1, 1, 950), (10, 3, 10, 'Named', 'named', 0, 1, NULL, 1, 960);" +
        "INSERT INTO project_teams (owner_id, team_id, project_id, role) VALUES (3, 7, 3, 'read');" +
        "INSERT INTO project_people (account_id, owner_id, project_id, given_at) VALUES (4, 3, 10, 60);",
    );
    const rows = d1.db
      .prepare(
        "SELECT p.id, p.owner_id, a.login, a.type, p.number, p.title, p.public, p.closed, p.template, p.short_description, p.readme, p.items, p.fields, p.created_at, p.updated_at, p.members_read, " +
          "(SELECT json_group_array(team_id) FROM project_teams WHERE project_id = p.id) AS teams, " +
          "(SELECT json_group_array(json_object('id', account_id, 'at', given_at)) FROM project_people WHERE project_id = p.id) AS people, " +
          "(SELECT json_group_array(repo_id) FROM project_links WHERE project_id = p.id) AS repos FROM projects p JOIN accounts a ON a.id = p.owner_id",
      )
      .all()
      .map((row): ListedRow => ({
        ...(row as Omit<ListedRow, "repos" | "teams" | "people">),
        teams: JSON.parse(String(row["teams"])) as number[],
        people: JSON.parse(String(row["people"])) as {
          id: number;
          at: number;
        }[],
        repos: JSON.parse(String(row["repos"])) as number[],
      }));
    const sqlite = reads(d1);
    const fake = reads(fakeD1(rows));
    for (const scope of [{ owner: 3 }, { repo: 10 }] as const)
      for (const seen of [
        stranger,
        { viewerId: 4, insideOf: OWNS, named: undefined },
        member(4),
        member(4, [7]),
        member(5, [], 0),
        outsider(4),
        outsider(5),
      ])
        for (const sort of [
          NEWEST_NUMBER,
          { by: "title", dir: "asc" },
          { by: "updated", dir: "desc" },
        ] as const)
          for (const closed of [undefined, false, true])
            for (const after of [undefined, 2]) {
              const q: ListQuery = { ...all, closed, sort, first: 2, after };
              assert.deepEqual(
                await listedProjects(fake, scope, seen, q),
                await listedProjects(sqlite, scope, seen, q),
                JSON.stringify([scope, seen, q]),
              );
            }
  });
});

void describe("a private Project with no access for members", () => {
  const LISTING: ProjectListing = {
    title: "Secret plans",
    public: false,
    closed: false,
    shortDescription: "Hush",
    readme: "All of it",
    template: true,
    makerId: undefined,
    membersRead: false,
    items: 0,
    fields: 0,
    status: undefined,
    targetDate: undefined,
    updatedAt: 900,
    teams: [{ teamId: 7, role: "read" }],
    people: [{ accountId: 9, givenAt: 60, made: false }],
  };
  /** Whether each list there is names Project 3 to `seen`. */
  const shown = async (d1: SqliteD1, seen: ProjectsSeen) => {
    const r = reads(d1);
    const has = (ps: readonly { readonly id: number }[]) =>
      ps.some((p) => p.id === 3);
    return {
      owner: has((await listedProjects(r, { owner: 3 }, seen, all)).projects),
      search: has(
        (
          await listedProjects(r, { owner: 3 }, seen, {
            ...all,
            query: "secret",
          })
        ).projects,
      ),
      repo: has((await listedProjects(r, { repo: 10 }, seen, all)).projects),
      choices: has(
        (
          await linkChoices(r, { id: 10, ownerId: 3 }, seen, {
            query: "",
            first: 30,
          })
        ).projects,
      ),
      templates: has(await ownerTemplates(r, 3, seen)),
      named: has(await projectsNamed(r, [{ owner: "acme", number: 3 }], seen)),
      ids: (await projectsByIds(r, [1, 3], seen)).has(3),
      team: has(
        (await teamProjects(r, 3, 7, seen, { after: 0, limit: 30 })).rows.map(
          (t) => t.project,
        ),
      ),
    };
  };
  const everywhere = (yes: boolean) => ({
    owner: yes,
    search: yes,
    repo: yes,
    choices: yes,
    templates: yes,
    named: yes,
    ids: yes,
    team: yes,
  });

  void it("is in every list for its organization's owners and whom it's given to, and in none for anyone else", async () => {
    const d1 = seeded();
    const w = { reads: primaryReads(d1), expected: DIRECTORY_MIGRATIONS };
    await setListing(w, 3, 3, LISTING);
    assert.deepEqual(
      await shown(d1, { viewerId: 5, insideOf: OWNS, named: undefined }),
      everywhere(true),
    );
    assert.deepEqual(await shown(d1, member(8)), everywhere(false));
    assert.deepEqual(await shown(d1, member(8, [6])), everywhere(false));
    assert.deepEqual(await shown(d1, member(8, [7])), everywhere(true));
    assert.deepEqual(await shown(d1, member(9)), everywhere(true));
    // They left the organization as it was given, or since, and are in it again.
    assert.deepEqual(await shown(d1, member(9, [], 60)), everywhere(false));
    assert.deepEqual(await shown(d1, stranger), everywhere(false));
    // Outside the organization, only by their own name, and by none given before it last ended for them.
    assert.deepEqual(await shown(d1, outsider(9)), everywhere(true));
    assert.deepEqual(await shown(d1, outsider(8)), everywhere(false));
    assert.deepEqual(await shown(d1, outsider(9, 60)), everywhere(false));
    // Somebody of that name in another organization is nobody here.
    assert.deepEqual(
      await shown(d1, {
        viewerId: 9,
        insideOf: {
          ownerId: 4,
          all: true,
          teams: [7],
        },
        named: { ownerId: 4, accountId: 9, since: 0 },
      }),
      everywhere(false),
    );
  });

  void it("shows to members when it's opened to them, and not while the directory was never told", async () => {
    const d1 = seeded();
    const w = { reads: primaryReads(d1), expected: DIRECTORY_MIGRATIONS };
    const bare = { ...LISTING, people: [], teams: [] };
    d1.db.exec("UPDATE projects SET template = 1 WHERE id = 3");
    assert.equal((await shown(d1, member(8))).owner, false);
    assert.equal(
      (await shown(d1, { viewerId: 5, insideOf: OWNS, named: undefined }))
        .owner,
      true,
    );
    // Renamed before it told the whole, it still hasn't.
    await setProject(w, 3, { ...bare, title: "Secret aims" });
    const told = () =>
      d1.db
        .prepare("SELECT title, members_read FROM projects WHERE id = 3")
        .get();
    assert.deepEqual(
      { ...told() },
      { title: "Secret aims", members_read: null },
    );
    await setListing(w, 3, 3, { ...bare, membersRead: true });
    assert.equal(told()?.["members_read"], 1);
    await setProject(w, 3, bare);
    assert.equal(told()?.["members_read"], 1);
    assert.deepEqual(await shown(d1, member(8)), {
      ...everywhere(true),
      team: false,
    });
    await setListing(w, 3, 3, bare);
    assert.deepEqual(await shown(d1, member(8)), everywhere(false));
  });

  void it("shows somebody outside whom one names that one, and no other nor how many there are", async () => {
    const d1 = seeded();
    const w = { reads: primaryReads(d1), expected: DIRECTORY_MIGRATIONS };
    // One that names them, one every member reads, and one that names nobody.
    await setListing(w, 3, 3, LISTING);
    d1.db.exec(
      "INSERT INTO projects (id, owner_id, number, title, title_lc, public, closed, created_at, updated_at) VALUES " +
        "(8, 3, 6, 'For members', 'for members', 0, 0, 2, 2), (9, 3, 7, 'For nobody', 'for nobody', 0, 1, 2, 2);",
    );
    await setListing(w, 8, 3, {
      ...LISTING,
      title: "For members",
      membersRead: true,
      people: [],
    });
    const list = async (seen: ProjectsSeen, q: Partial<ListQuery> = {}) => {
      const page = await listedProjects(reads(d1), { owner: 3 }, seen, {
        ...all,
        visibility: "private",
        closed: undefined,
        ...q,
      });
      return [page.projects.map((p) => p.title), page.open, page.closed];
    };
    assert.deepEqual(await list(outsider(9)), [["Secret plans"], 1, 0]);
    assert.deepEqual(await list(outsider(8)), [[], 0, 0]);
    assert.deepEqual(await list(member(9)), [
      ["For members", "Secret plans"],
      2,
      0,
    ]);
    // A search counts what it matches, and says no more.
    assert.deepEqual(await list(outsider(9), { query: "for" }), [[], 0, 0]);
    // One that members read too is counted once for whoever it names.
    await setListing(w, 3, 3, { ...LISTING, membersRead: true });
    assert.deepEqual(await list(outsider(9)), [["Secret plans"], 1, 0]);
  });

  void it("goes by a Tenant's word of the caller, and gives nothing by one that doesn't speak of teams or names", () => {
    const word = (standing: string) =>
      seenAt(5, 3, { standing, teams: [], named: null });
    assert.deepEqual(word("member"), {
      viewerId: 5,
      insideOf: { ownerId: 3, all: false, teams: [] },
      named: undefined,
    });
    assert.deepEqual(word("outside"), seenAlone(5));
    assert.equal(word("owner-reader").insideOf?.all, true);
    assert.equal(word("reader").insideOf?.all, false);
    // Named, somebody outside is still outside.
    assert.deepEqual(
      seenAt(5, 3, {
        standing: "outside",
        teams: [],
        named: { accountId: 5, since: 7 },
      }),
      {
        viewerId: 5,
        insideOf: undefined,
        named: { ownerId: 3, accountId: 5, since: 7 },
      },
    );
  });
});

/** A D1 that answers listedProjects' statements from listedAnswer alone. */
function fakeD1(rows: readonly ListedRow[]): D1Like {
  const answer = (st: D1StatementLike): unknown[] => {
    if (!(st instanceof FakeStatement)) throw new Error("not a fake statement");
    return listedAnswer(st.sql, st.params, rows) ?? [];
  };
  return {
    withSession: () => ({
      prepare: (sql: string) => new FakeStatement(sql, [], answer),
      batch: (statements: D1StatementLike[]) =>
        Promise.resolve(
          statements.map((st) => ({ results: answer(st), meta: {} })),
        ),
      getBookmark: () => null,
    }),
  };
}

class FakeStatement implements D1StatementLike {
  readonly sql: string;
  readonly params: readonly unknown[];
  private readonly answer: (st: D1StatementLike) => unknown[];
  constructor(
    sql: string,
    params: readonly unknown[],
    answer: (st: D1StatementLike) => unknown[],
  ) {
    this.sql = sql;
    this.params = params;
    this.answer = answer;
  }
  bind(...values: unknown[]): D1StatementLike {
    return new FakeStatement(this.sql, values, this.answer);
  }
  all<T>(): Promise<{ results: T[] }> {
    return Promise.resolve({ results: this.answer(this) as T[] });
  }
}

void describe("the Projects of others that name somebody (githost#1175)", () => {
  /** Whom 9 has a role from: [owner, Project, when], and whether from making it. */
  const given = (
    rows: readonly (readonly [number, number, number, boolean?])[],
  ) => {
    const d1 = seeded();
    for (const [ownerId, projectId, at, made = false] of rows) {
      d1.db
        .prepare(
          "INSERT OR IGNORE INTO accounts (id, login, login_lc, type, created_at) VALUES (?1, 'o' || ?1, 'o' || ?1, 'User', 1)",
        )
        .run(ownerId);
      d1.db
        .prepare(
          "INSERT OR IGNORE INTO projects (id, owner_id, number, title, title_lc, public, closed, created_at, updated_at) VALUES (?1, ?2, ?1, 't', 't', 0, 0, 1, 1)",
        )
        .run(projectId, ownerId);
      d1.db
        .prepare(
          "INSERT INTO project_people (account_id, owner_id, project_id, given_at, made) VALUES (9, ?, ?, ?, ?)",
        )
        .run(ownerId, projectId, at, made ? 1 : 0);
    }
    return d1;
  };

  void it("by owner, who last gave one first, without the ones they made or somebody else's", async () => {
    const r = reads(
      given([
        [3, 1, 10],
        [3, 3, 40],
        [3, 2, 50, true],
        [4, 5, 30],
        [9, 90, 99],
        [7, 70, 98, true],
      ]),
    );
    const { owners, next } = await sharedProjects(r, 9, undefined);
    assert.deepEqual(
      owners.map((o) => [
        o.login,
        o.type,
        o.projects.map((p) => [p.project.title, p.givenAt]),
      ]),
      [
        [
          "acme",
          "Organization",
          [
            ["Secret plans", 40],
            ["Roadmap", 10],
          ],
        ],
        ["bob", "User", [["Bob road", 30]]],
      ],
    );
    assert.equal(next, undefined);
    assert.deepEqual((await sharedProjects(r, 8, undefined)).owners, []);
  });

  void it("without anybody the account blocks, and with them again once it doesn't", async () => {
    const d1 = given([
      [3, 1, 10],
      [4, 5, 30],
    ]);
    const owners = async () =>
      (await sharedProjects(reads(d1), 9, undefined)).owners.map(
        (o) => o.login,
      );
    // Somebody else's list is theirs.
    d1.db.exec(
      "INSERT INTO blocks (owner_id, blocked_id) VALUES (8, 3), (9, 4)",
    );
    assert.deepEqual(await owners(), ["acme"]);
    d1.db.exec("DELETE FROM blocks WHERE owner_id = 9");
    assert.deepEqual(await owners(), ["bob", "acme"]);
  });

  void it("with the account's own agents that each names too, by name", async () => {
    const d1 = given([
      [3, 1, 10],
      [3, 3, 40],
    ]);
    d1.db.exec(
      "INSERT INTO agents (id, owner_id, name, name_lc, retired_at) VALUES " +
        "(1073741901, 9, 'Yard-wren', 'yard-wren', NULL), (1073741902, 9, 'dock', 'dock', NULL)," +
        " (1073741903, 9, 'gone', 'gone', 5), (1073741904, 4, 'bobs', 'bobs', NULL);" +
        "INSERT INTO project_people (account_id, owner_id, project_id, given_at) VALUES " +
        "(1073741901, 3, 3, 41), (1073741902, 3, 3, 42), (1073741903, 3, 3, 43), (1073741904, 3, 3, 44), (1073741904, 3, 1, 45);",
    );
    const { owners } = await sharedProjects(reads(d1), 9, undefined);
    assert.deepEqual(
      owners.map((o) => o.projects.map((p) => [p.project.id, p.agents])),
      [
        [
          [3, ["dock", "Yard-wren"]],
          [1, []],
        ],
      ],
    );
  });

  void it("a few owners at a time, each once however many it gave, and its newest", async () => {
    const all = Array.from(
      { length: 2 * SHARED_OWNERS + 1 },
      (_, i) => 100 + i,
    );
    const many = Array.from({ length: 500 }, (_, i) => 5000 + i);
    const r = reads(
      given([
        // Two gave at the same moment: their ids say which is first.
        ...all.map((id) => [id, 1000 + id, Math.floor(id / 2)] as const),
        ...many.map((id) => [200, id, id] as const),
      ]),
    );
    const seen: number[] = [];
    let after: Awaited<ReturnType<typeof sharedProjects>>["next"];
    let pages = 0;
    do {
      const page = await sharedProjects(r, 9, after);
      assert.ok(page.owners.length <= SHARED_OWNERS);
      seen.push(...page.owners.map((o) => o.ownerId));
      if (pages === 0)
        assert.deepEqual(
          page.owners[0]?.projects.map((p) => p.givenAt),
          many.slice(-SHARED_EACH).toReversed(),
        );
      after = page.next;
      pages++;
    } while (after !== undefined);
    assert.deepEqual(seen, [200, ...all.toReversed()]);
    assert.equal(pages, 3);
  });

  void it("goes on past owners whose Projects the directory hasn't, deleted ones among them", async () => {
    const all = Array.from({ length: 12 }, (_, i) => 100 + i);
    const d1 = given(all.map((id) => [id, 1000 + id, id] as const));
    // One deleted as it is now, and a whole page's as 75 left them: their people still here.
    await setDeleted(
      { reads: primaryReads(d1), expected: DIRECTORY_MIGRATIONS },
      1104,
      { title: "t", deletedAt: 9, deletedBy: 104, makerId: undefined },
    );
    d1.db.exec("DELETE FROM projects WHERE id BETWEEN 1107 AND 1111");
    const seen: number[] = [];
    let after: Awaited<ReturnType<typeof sharedProjects>>["next"];
    do {
      const page = await sharedProjects(reads(d1), 9, after);
      seen.push(...page.owners.map((o) => o.ownerId));
      after = page.next;
    } while (after !== undefined);
    assert.deepEqual(seen, [106, 105, 103, 102, 101, 100]);
  });

  void it("walks an index from owner to owner, never every Project one of them gave", () => {
    const d1 = given([[3, 1, 10]]);
    const plan = d1.db
      .prepare("EXPLAIN QUERY PLAN " + SHARED_SQL)
      .all(...Array.from({ length: SHARED_SQL.split("?").length - 1 }, () => 1))
      .map((row) => String(row["detail"]));
    // No Project or account is looked for but by its id.
    for (const d of plan)
      assert.doesNotMatch(d, /^SCAN (p|a|projects|accounts)\b/);
    // Whose agents a Project names: by that Project, whose people are few.
    const ofProject = /project_people_project \(project_id=\?\)/;
    const people = plan.filter(
      (d) => d.includes("project_people") && !ofProject.test(d),
    );
    assert.equal(plan.filter((d) => ofProject.test(d)).length, 1);
    assert.ok(people.length >= 4, plan.join("\n"));
    for (const d of people) assert.match(d, /^SEARCH .*account_id=\?/);
    assert.equal(
      people.filter((d) => /owner_id[=>]\?/.test(d)).length,
      // All but the first owner of all, which is one row at the front of the index.
      people.length - 1,
      people.join("\n"),
    );
  });
});
