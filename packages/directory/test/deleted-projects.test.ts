import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { primaryReads, type Writer } from "../src/d1.ts";
import {
  deletedProjectId,
  deletedProjects,
  listedProjects,
  type InsideOwner,
  projectByNumber,
  projectsOwnedAfter,
} from "../src/project-reads.ts";
import {
  claimProject,
  releaseProject,
  setDeleted,
  setListing,
  type ProjectListing,
} from "../src/projects.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

// acme (3, an organization) has three Projects, the first linked to repositories 10 and 11 and shared
// with team 7. ada (4) deletes them, or her agent (1073741900) does.
function world(): { readonly d1: SqliteD1; readonly w: Writer } {
  const d1 = new SqliteD1();
  assert.equal(d1.migrate(MIGRATIONS), DIRECTORY_MIGRATIONS.length);
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES " +
      "(3, 'acme', 'acme', 'Organization', 1), (4, 'ada', 'ada', 'User', 1);" +
      "INSERT INTO agents (id, owner_id, name, name_lc) VALUES (1073741900, 4, 'tidy', 'tidy');" +
      "INSERT INTO projects (id, owner_id, number, title, title_lc, public, closed, created_at, updated_at) VALUES " +
      "(1, 3, 1, 'Roadmap', 'roadmap', 1, 0, 100, 500), " +
      "(2, 3, 2, 'Launch', 'launch', 1, 0, 100, 600), " +
      "(5, 3, 3, 'Next', 'next', 0, 0, 100, 700);" +
      "INSERT INTO project_links (project_id, repo_id, at) VALUES (1, 10, 21), (1, 11, 22);" +
      "INSERT INTO project_teams (owner_id, team_id, project_id, role) VALUES (3, 7, 1, 'write');" +
      "INSERT INTO project_people (account_id, owner_id, project_id, given_at) VALUES (4, 3, 1, 50);",
  );
  return {
    d1,
    w: { reads: primaryReads(d1), expected: DIRECTORY_MIGRATIONS },
  };
}

const ROADMAP: ProjectListing = {
  title: "Roadmap",
  public: true,
  closed: false,
  shortDescription: undefined,
  readme: undefined,
  template: false,
  makerId: undefined,
  membersRead: true,
  items: 4,
  fields: 12,
  status: undefined,
  targetDate: undefined,
  updatedAt: 500,
  teams: [{ teamId: 7, role: "write" }],
  people: [{ accountId: 4, givenAt: 50, made: false }],
};

/** An owner of acme, who sees all of its Projects. */
const OWNS: InsideOwner = {
  ownerId: 3,
  all: true,
  teams: [],
};
const seen = { viewerId: 4, insideOf: OWNS, named: undefined };
const all = {
  query: "",
  closed: false,
  first: 30,
  after: undefined,
} as const;

/** Everything the directory's tables have of Project `id`, but what a whole telling writes anew. */
const rows = (d1: SqliteD1, id: number) => ({
  project: d1.db
    .prepare(
      "SELECT id, owner_id, number, title, title_lc, public, created_at, updated_at FROM projects WHERE id = ?",
    )
    .all(id),
  links: d1.db
    .prepare(
      "SELECT repo_id, at FROM project_links WHERE project_id = ? ORDER BY repo_id",
    )
    .all(id),
  teams: d1.db
    .prepare("SELECT team_id, role FROM project_teams WHERE project_id = ?")
    .all(id),
  people: d1.db
    .prepare(
      "SELECT account_id, given_at, made FROM project_people WHERE project_id = ?",
    )
    .all(id),
});

void describe("a deleted Project in the directory (githost/githost#885)", () => {
  void it("is in no list, count or name, but its owner's deleted ones, with who deleted it", async () => {
    const { w } = world();
    await setDeleted(w, 1, {
      title: "Roadmap",
      deletedAt: 1_000,
      deletedBy: 4,
      makerId: undefined,
    });
    const own = await listedProjects(w.reads, { owner: 3 }, seen, all);
    assert.deepEqual(
      own.projects.map((p) => p.title),
      ["Next", "Launch"],
    );
    assert.equal(own.open, 2);
    const linked = await listedProjects(w.reads, { repo: 10 }, seen, all);
    assert.equal(linked.projects.length + linked.open, 0);
    assert.equal(await projectByNumber(w.reads, "acme", 1), undefined);
    assert.equal(await deletedProjectId(w.reads, "Acme", 1), 1);
    assert.equal(await deletedProjectId(w.reads, "acme", 2), undefined);
    assert.deepEqual((await deletedProjects(w.reads, 3, undefined, 10)).items, [
      {
        id: 1,
        ownerId: 3,
        number: 1,
        title: "Roadmap",
        createdAt: 100,
        deletedAt: 1_000,
        deletedBy: 4,
        deletedByLogin: "ada",
        makerLogin: undefined,
      },
    ]);
  });

  void it("comes back as it was, with its links, however often each is told", async () => {
    const { d1, w } = world();
    const was = rows(d1, 1);
    const counts = () =>
      d1.db.prepare("SELECT * FROM project_counts WHERE owner_id = 3").all();
    const counted = counts();
    for (let i = 0; i < 2; i++)
      await setDeleted(w, 1, {
        title: "Roadmap",
        deletedAt: 1_000,
        deletedBy: 4,
        makerId: undefined,
      });
    // Whom it names isn't kept meanwhile: the restore tells it again.
    assert.deepEqual(rows(d1, 1).people, []);
    for (let i = 0; i < 2; i++) await setListing(w, 1, 3, ROADMAP);
    assert.deepEqual(rows(d1, 1), was);
    assert.deepEqual(counts(), counted);
    assert.deepEqual(
      (await deletedProjects(w.reads, 3, undefined, 10)).items,
      [],
    );
  });

  void it("says which agent made it, there and deleted, and nothing for one a person made", async () => {
    const { d1, w } = world();
    d1.db.exec("INSERT INTO project_numbers (owner_id, last) VALUES (3, 3)");
    const maker = 1073741900;
    const makers = async () => [
      (await listedProjects(w.reads, { owner: 3 }, seen, all)).projects.map(
        (p) => [p.title, p.makerLogin],
      ),
      (await deletedProjects(w.reads, 3, undefined, 10)).items.map((p) => [
        p.title,
        p.makerLogin,
      ]),
    ];
    await setListing(w, 1, 3, { ...ROADMAP, updatedAt: 800, makerId: maker });
    const there = [
      [
        ["Roadmap", "ada/tidy"],
        ["Next", undefined],
        ["Launch", undefined],
      ],
      [],
    ];
    assert.deepEqual(await makers(), there);
    await setDeleted(w, 1, {
      title: "Roadmap",
      deletedAt: 1_000,
      deletedBy: 4,
      makerId: maker,
    });
    assert.deepEqual((await makers())[1], [["Roadmap", "ada/tidy"]]);
    await setListing(w, 1, 3, { ...ROADMAP, updatedAt: 800, makerId: maker });
    assert.deepEqual(await makers(), there);
    const made = await claimProject(w, {
      ownerId: 3,
      title: "Scratch",
      makerId: maker,
      membersRead: true,
    });
    assert.equal(
      (await projectByNumber(w.reads, "acme", made.number))?.makerLogin,
      "ada/tidy",
    );
  });

  void it("deleted again before its restore was heard of, is deleted as it was last", async () => {
    const { d1, w } = world();
    await setDeleted(w, 1, {
      title: "Roadmap",
      deletedAt: 1_000,
      deletedBy: 4,
      makerId: undefined,
    });
    await setDeleted(w, 1, {
      title: "Plan",
      deletedAt: 2_000,
      deletedBy: 77,
      makerId: undefined,
    });
    const { items } = await deletedProjects(w.reads, 3, undefined, 10);
    assert.deepEqual(
      items.map((p) => [p.title, p.deletedAt, p.deletedBy]),
      [["Plan", 2_000, 77]],
    );
    await releaseProject(w, 1);
    assert.deepEqual(rows(d1, 1), {
      project: [],
      links: [],
      teams: [],
      people: [],
    });
  });

  void it("lists the newest deletion first, a page at a time, an agent by its name", async () => {
    const { w } = world();
    await setDeleted(w, 1, {
      title: "Roadmap",
      deletedAt: 1_000,
      deletedBy: 4,
      makerId: undefined,
    });
    await setDeleted(w, 2, {
      title: "Launch",
      deletedAt: 3_000,
      deletedBy: 1073741900,
      makerId: undefined,
    });
    await setDeleted(w, 5, {
      title: "Next",
      deletedAt: 1_000,
      deletedBy: 77,
      makerId: undefined,
    });
    const first = await deletedProjects(w.reads, 3, undefined, 2);
    assert.deepEqual(
      first.items.map((p) => [p.id, p.deletedByLogin]),
      [
        [2, "ada/tidy"],
        [5, null],
      ],
    );
    const second = await deletedProjects(w.reads, 3, first.next, 2);
    assert.deepEqual(
      second.items.map((p) => p.id),
      [1],
    );
    assert.equal(second.next, undefined);
  });

  void it("is among those an organization's removal goes through, and gone for good it doesn't come back", async () => {
    const { d1, w } = world();
    await setDeleted(w, 2, {
      title: "Launch",
      deletedAt: 1_000,
      deletedBy: 4,
      makerId: undefined,
    });
    assert.deepEqual(
      (await projectsOwnedAfter(w.reads, 3, 0, 2)).map((p) => p.id),
      [1, 2],
    );
    assert.deepEqual(
      (await projectsOwnedAfter(w.reads, 3, 2, 2)).map((p) => p.id),
      [5],
    );
    await releaseProject(w, 2);
    assert.deepEqual(
      (await projectsOwnedAfter(w.reads, 3, 0, 10)).map((p) => p.id),
      [1, 5],
    );
    await setListing(w, 2, 3, { ...ROADMAP, title: "Launch" });
    await setDeleted(w, 2, {
      title: "Launch",
      deletedAt: 2_000,
      deletedBy: 4,
      makerId: undefined,
    });
    assert.deepEqual(rows(d1, 2).project, []);
    assert.equal(await deletedProjectId(w.reads, "acme", 2), undefined);
  });
});
