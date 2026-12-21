// A Project's export and restore in the Workers runtime (githost/githost#190): the same Project comes
// back, under its number and a new id, with the people and repositories its rows name made this
// instance's. One instance stands for both here: the Project is deleted between, and a page of
// `people` or `repositories` changed on the way stands for an instance that numbers them otherwise.
import type { DurableObjectState } from "@cloudflare/workers-types";
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { reads } from "@githost/directory/d1";
import {
  instanceProjects,
  linkedRepos,
  projectById,
  projectByNumber,
} from "@githost/directory/project-reads";
import type { Principal } from "@githost/lib/claims";
import type { ListedPage } from "../src/project-items/project-items-sql.ts";
import type { Manifest } from "../src/projects/projects-backup.ts";
import { CLASSES } from "../src/projects/projects-export.ts";
import type { Page } from "../src/export/export.ts";
import { PROJECT_TABLES } from "../src/export/owner-tables.ts";
import { ELSEWHERE } from "../src/export/restore-remap.ts";
import type * as Projects from "../src/projects/projects.ts";
import * as ProjectsSql from "../src/projects/projects-sql.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OWNER = 5801;
const FRIEND = 5802;
const OTHER = 5803;
const ORG = 5804;

const sealOf = (id: number): Promise<string> => {
  const sub: Principal = {
    kind: "user",
    id,
    login: "b" + String(id),
    owner: null,
    chain: [],
    token: null,
    session: null,
    credential: { kind: "signed-in" },
    grantVersion: null,
  };
  return testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });
};

/** api's claim for a site administrator. */
const administrator = (purpose = "admin"): Promise<string> =>
  testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose, for: OTHER },
  });

/** api's claim for the instance's own restore, acting for a site administrator: all a restore takes. */
const restorer = (): Promise<string> => administrator("instance-restore");

interface Stub {
  fetch(url: string, init: RequestInit): Promise<Response>;
}

async function raw(
  stub: Stub,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<Response> {
  return stub.fetch("https://do.local" + path, {
    method,
    headers: {
      ...(token === undefined ? {} : { Authorization: "Bearer " + token }),
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function ok<T>(
  stub: Stub,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await raw(stub, token, method, path, body);
  const text = await res.text();
  if (!res.ok)
    throw new Error(`${method} ${path}: ${String(res.status)} ${text}`);
  return (text === "" ? null : JSON.parse(text)) as T;
}

async function statusOf(...call: Parameters<typeof raw>): Promise<number> {
  const res = await raw(...call);
  await res.text();
  return res.status;
}

const projectDomain = (id: number) =>
  env.ProjectDomain.getByName("p" + String(id));
const projectOf = (id: number) => projectDomain(id) as never as Stub;
const tenantOf = (id: number) =>
  env.TenantDomain.getByName("t" + String(id)) as never as Stub;
const repoOf = (id: number) =>
  env.RepoDomain.getByName("r" + String(id)) as never as Stub;
/** RepoService, as api reaches it. */
const service: Stub = {
  fetch: (url, init) => handleRepoService(new Request(url, init), env),
};

let names = 0;
async function makeRepo(): Promise<{ id: number; name: string }> {
  const name = "kept-" + String(names++);
  const token = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "create", on: await sealOf(OWNER) },
  });
  const made = await ok<{ repoId: number }>(service, token, "POST", "/repos", {
    owner: { id: OWNER },
    name,
    visibility: "private",
  });
  return { id: made.repoId, name };
}

interface Copy {
  readonly manifest: Manifest;
  readonly tables: Record<string, Page>;
}

/** The whole export, as the backup reads it. */
async function copyOf(id: number, then?: () => Promise<void>): Promise<Copy> {
  const token = await administrator();
  const P = projectOf(id);
  const manifest = await ok<Manifest>(P, token, "POST", "/export");
  await then?.();
  const tables: Record<string, Page> = {};
  for (const t of manifest.tables) {
    const rows: (readonly unknown[])[] = [];
    let after: number | null = 0;
    while (after !== null) {
      const page: Page = await ok<Page>(
        P,
        token,
        "GET",
        `/export/${manifest.id}/tables/${t.name}?after=${String(after)}`,
      );
      rows.push(...page.rows);
      after = page.next;
    }
    expect([t.name, rows.length]).toEqual([t.name, t.rows]);
    tables[t.name] = { columns: t.columns, rows, next: null, people: [] };
  }
  await ok(P, token, "DELETE", `/export/${manifest.id}`);
  return { manifest, tables };
}

/** The copy brought back, as scripts/backup.ts does; `repos` those that are back, by owner/name. */
async function bringBack(
  copy: Copy,
  repos: readonly string[],
): Promise<{
  id: number;
  rows: number;
  repositories: number[];
  unfound: Record<string, number>;
}> {
  const token = await restorer();
  const unfound: Record<string, number> = {};
  const { id, restore } = await ok<{ id: number; restore: string }>(
    service,
    token,
    "POST",
    "/projects/restore",
    { manifest: copy.manifest },
  );
  const P = projectOf(id);
  for (const t of copy.manifest.tables) {
    const page = copy.tables[t.name];
    if (page === undefined) continue;
    const rows =
      t.name === "repositories"
        ? page.rows.filter((r) => repos.includes(String(r[1])))
        : page.rows;
    const staged = await ok<{ unfound?: number }>(
      P,
      token,
      "POST",
      `/restore/${restore}/tables/${t.name}`,
      { columns: page.columns, rows },
    );
    if (staged.unfound !== undefined) unfound[t.name] = staged.unfound;
  }
  // A bounded step each call, asked until done; rows counted across them.
  let rows = 0;
  let made: { done: boolean; rows: number; repositories: number[] };
  do {
    made = await ok<{ done: boolean; rows: number; repositories: number[] }>(
      P,
      token,
      "POST",
      `/restore/${restore}/commit`,
    );
    rows += made.rows;
  } while (!made.done);
  for (const r of made.repositories)
    await ok(P, token, "POST", `/restore/${restore}/repositories/${String(r)}`);
  await ok(P, token, "DELETE", `/restore/${restore}`);
  return { id, rows, repositories: made.repositories, unfound };
}

/** A column of a copy's table, by row. */
const column = (c: Copy, table: string, name: string): unknown[] => {
  const t = c.tables[table];
  return (t?.rows ?? []).map((r) => r[t?.columns.indexOf(name) ?? -1]);
};

interface Made {
  readonly project: Projects.ProjectVal;
  readonly here: { id: number; name: string };
  readonly gone: { id: number; name: string };
  readonly issue: number;
}

/** A Project with fields, views, workflows, people and items: an issue of each of two repositories, and a draft. */
async function makeFull(title: string): Promise<Made> {
  const owner = await sealOf(OWNER);
  const project = await ok<Projects.ProjectVal>(
    tenantOf(OWNER),
    owner,
    "POST",
    "/projects",
    { title, ownerLogin: "b5801" },
  );
  const P = projectOf(project.id);
  await ok(P, owner, "PATCH", "/", {
    shortDescription: "What we keep",
    readme: "# Kept",
    public: true,
  });
  await ok(P, owner, "POST", "/fields", { name: "Notes", dataType: "TEXT" });
  const size = await ok<Projects.FramedField>(P, owner, "POST", "/fields", {
    name: "Size",
    dataType: "SINGLE_SELECT",
    options: [{ name: "Small", color: "BLUE", description: "" }],
  });
  await ok(P, owner, "POST", "/fields", {
    name: "Areas",
    dataType: "MULTI_SELECT",
    options: [
      { name: "Web", color: "BLUE", description: "" },
      { name: "API", color: "GREEN", description: "" },
    ],
  });
  await ok(P, owner, "POST", "/fields", {
    name: "Sprint",
    dataType: "ITERATION",
    iteration: {
      startDate: "2026-12-07",
      duration: 14,
      iterations: [{ title: "One", startDate: "2026-12-07", duration: 14 }],
    },
  });
  await ok(P, owner, "POST", "/views", { name: "By size", layout: "board" });
  await ok(P, owner, "PUT", "/collaborators", {
    collaborators: [
      { id: FRIEND, login: "b5802", type: "User", role: "write" },
    ],
  });
  const here = await makeRepo();
  const gone = await makeRepo();
  let issue = 0;
  for (const r of [here, gone]) {
    const opened = await ok<{ number: number }>(
      repoOf(r.id),
      owner,
      "POST",
      "/issues",
      { title: "From " + r.name, body: "its own words" },
    );
    if (r === here) issue = opened.number;
    const { item } = await ok<Projects.FramedItem>(P, owner, "POST", "/items", {
      repoId: r.id,
      owner: "b5801",
      repo: r.name,
      number: opened.number,
    });
    await ok(P, owner, "PATCH", `/items/${String(item.itemId)}`, {
      named: [
        { field: "Status", value: "In Progress" },
        { field: "Notes", value: "note on " + r.name },
        { field: "Size", value: "Small" },
        { field: "Areas", value: ["API", "Web"] },
      ],
    });
    await ok(P, owner, "PUT", `/links/${String(r.id)}`);
    // An auto-add from each: the one whose repository doesn't come back mustn't come back either.
    await ok(P, owner, "POST", "/workflows/auto-add", {
      repoId: r.id,
      owner: "b5801",
      repo: r.name,
      filter: "is:issue launch",
      enabled: true,
    });
  }
  await ok(P, owner, "PUT", "/workflows/auto-archive", {
    enabled: true,
    filter: "is:closed",
  });
  await ok(P, owner, "POST", "/charts", {
    name: "By size",
    kind: "field",
    layout: "bar",
    xField: size.field.fieldId,
    groupField: null,
    sumField: null,
    filter: "",
  });
  await ok(P, owner, "POST", "/charts", {
    name: "Since the start",
    kind: "time",
    range: "custom",
    from: 1_790_000_000_000,
    to: null,
    sumField: null,
    filter: "is:issue",
  });
  await ok(P, owner, "POST", "/drafts", { title: "Later", body: "a draft's" });
  return { project, here, gone, issue };
}

beforeAll(async () => {
  await applyDirectory(env.directory);
  for (const id of [OWNER, FRIEND, OTHER]) {
    await addAccount(env.directory, { id, login: "b" + String(id) });
    await ok(
      tenantOf(id),
      await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose: "construct", anonymous: true },
      }),
      "POST",
      "/",
      { tenantId: id, kind: "User", firstOwner: null },
    );
  }
  // An organization, for a Project that gives its teams a role.
  const fromAuth = async (path: string, purpose: string, body: unknown) =>
    ok(
      tenantOf(ORG),
      await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: { kind: "service", purpose, anonymous: true },
      }),
      "POST",
      path,
      body,
    );
  await addAccount(env.directory, { id: ORG, login: "b5804" });
  await env.directory
    .prepare("UPDATE accounts SET type = 'Organization' WHERE id = ?")
    .bind(ORG)
    .run();
  await fromAuth("/", "construct", {
    tenantId: ORG,
    kind: "Organization",
    firstOwner: OWNER,
  });
  await fromAuth("/replication/deliver", "replication", {
    stream: { kind: "account", id: ORG },
    events: [
      {
        type: "account/created",
        seq: 1,
        at: 0,
        accountId: ORG,
        login: "b5804",
        kind: "Organization",
        ownerId: null,
        name: "",
      },
    ],
  });
});

describe("a Project's backup", () => {
  it("carries every table it says it does, and no other", () => {
    expect(Object.keys(CLASSES.exported).sort()).toEqual(
      Object.keys(PROJECT_TABLES.carried).sort(),
    );
  });

  it("comes back the same under its number: private, with what isn't here kept out of sight", async () => {
    const { project, here, gone, issue } = await makeFull("Kept whole");
    const owner = await sealOf(OWNER);
    // It recorded a migration this githost no longer has, which its backup doesn't name.
    await runInDurableObject(projectDomain(project.id), (_, state) => {
      state.storage.sql.exec(
        "INSERT INTO _migrations (aspect, version, name, at) VALUES ('removed', 1, 'removed', 1)",
      );
    });
    const copy = await copyOf(project.id);
    // An issue's text is its repository's; a draft's is the Project's.
    const facts = column(copy, "items", "facts").map(String);
    expect(facts.filter((f) => f.includes("its own words"))).toEqual([]);
    expect(facts.filter((f) => f.includes("a draft's"))).toHaveLength(1);
    // Only who and what its rows name.
    expect(column(copy, "people", "login")).toEqual(["b5801", "b5802"]);
    expect(column(copy, "repositories", "full_name")).toEqual([
      "b5801/" + here.name,
      "b5801/" + gone.name,
    ]);

    await ok(projectOf(project.id), owner, "DELETE", "/");
    const back = await bringBack(copy, ["b5801/" + here.name]);
    expect(back.id).not.toBe(project.id);
    expect(back.repositories).toEqual([here.id]);
    const again = await copyOf(back.id);

    // Every row as it was, but for what a restore changes.
    for (const t of Object.keys(CLASSES.exported))
      if (!["project", "items", "auto_adds"].includes(t))
        expect([t, again.tables[t]?.rows]).toEqual([t, copy.tables[t]?.rows]);
    for (const c of copy.tables["project"]?.columns ?? [])
      expect([c, column(again, "project", c)]).toEqual([
        c,
        c === "id"
          ? [back.id]
          : c === "public"
            ? [0]
            : column(copy, "project", c),
      ]);
    for (const c of copy.tables["items"]?.columns ?? [])
      if (c !== "facts")
        expect([c, column(again, "items", c)]).toEqual([
          c,
          c === "repo_id"
            ? [here.id, ELSEWHERE + gone.id, null]
            : column(copy, "items", c),
        ]);
    // The auto-add from the repository that's back takes from it here; the other's is gone, so
    // it can't take from whichever repository has that id on this instance.
    expect(column(again, "auto_adds", "repo_id")).toEqual([here.id]);
    expect(column(again, "auto_adds", "by_id")).toEqual([OWNER]);
    expect(column(again, "auto_adds", "repo")).toEqual([here.name]);
    expect(again.tables["sqlite_sequence"]?.rows).toEqual(
      expect.arrayContaining([
        ...(copy.tables["sqlite_sequence"]?.rows ?? []).filter((r) =>
          ["items", "fields", "views"].includes(String(r[0])),
        ),
      ]),
    );

    const indexed = await projectByNumber(
      reads(env.directory),
      "b5801",
      project.number,
    );
    expect(indexed).toMatchObject({
      id: back.id,
      title: "Kept whole",
      public: false,
      shortDescription: "What we keep",
      items: 3,
    });
    expect(await linkedRepos(reads(env.directory), back.id)).toEqual([here.id]);

    // The repository that's back knows its issue is an item again, with its Status.
    const listed = await ok<ListedPage>(
      repoOf(here.id),
      owner,
      "GET",
      `/project-items/${String(issue)}`,
    );
    expect(listed.rows).toContainEqual({
      projectId: back.id,
      itemId: Number(column(copy, "items", "item_id")[0]),
      status: expect.objectContaining({ name: "In Progress" }) as unknown,
    });

    // Its auto-add takes from it again: a new issue its filter takes becomes an item.
    const launch = await ok<{ number: number }>(
      repoOf(here.id),
      owner,
      "POST",
      "/issues",
      { title: "Plan the launch", body: "" },
    );
    await runDurableObjectAlarm(
      env.RepoDomain.getByName("r" + String(here.id)),
    );
    const items = await ok<Projects.FramedItems>(
      projectOf(back.id),
      owner,
      "GET",
      "/items?first=50",
    );
    expect(
      items.page.rows.filter(
        (i) =>
          "facts" in i.content && i.content.facts.title === "Plan the launch",
      ),
    ).toHaveLength(1);
    expect(
      (
        await ok<ListedPage>(
          repoOf(here.id),
          owner,
          "GET",
          `/project-items/${String(launch.number)}`,
        )
      ).rows.map((r) => r.projectId),
    ).toEqual([back.id]);
  });

  it("comes back with its items counted as they are", async () => {
    const { project } = await makeFull("Counted");
    const owner = await sealOf(OWNER);
    const P = projectOf(project.id);
    // A fourth item, archived: three in its views, four in all.
    const { item } = await ok<Projects.FramedItem>(
      P,
      owner,
      "POST",
      "/drafts",
      {
        title: "Shelved",
      },
    );
    await ok(P, owner, "PATCH", `/items/${String(item.itemId)}`, {
      archived: true,
    });
    const copy = await copyOf(project.id);
    await ok(P, owner, "DELETE", "/");
    const back = await bringBack(copy, []);
    const counts = await runInDurableObject(
      projectDomain(back.id),
      (_o, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ all: number; open: number; n: number; m: number }>(
            'SELECT items_all AS "all", items_open AS open, (SELECT count(*) FROM items) AS n, ' +
              "(SELECT count(*) FROM items WHERE archived_at IS NULL) AS m FROM project",
          )
          .one(),
    );
    expect(counts).toEqual({ all: 4, open: 3, n: 4, m: 3 });
    // Its columns aren't in the export: they're made again from its items and values.
    const columns = await runInDurableObject(
      projectDomain(back.id),
      (_o, state: DurableObjectState) => {
        const { sql } = state.storage;
        while (ProjectsSql.openValuesPending(sql))
          ProjectsSql.fillOpenValues(sql);
        const rows = (q: string) => sql.exec(q).toArray();
        return {
          kept: rows(
            "SELECT field_id, value, position, item_id FROM open_values ORDER BY 1, 2, 3, 4",
          ),
          derived: rows(
            "SELECT f.field_id, coalesce(v.text, '') AS value, i.position, i.item_id FROM fields f JOIN items i " +
              "LEFT JOIN item_values v ON v.item_id = i.item_id AND v.field_id = f.field_id " +
              "WHERE f.data_type IN ('SINGLE_SELECT', 'ITERATION') AND i.archived_at IS NULL ORDER BY 1, 2, 3, 4",
          ),
        };
      },
    );
    expect(columns.kept.length).toBeGreaterThan(0);
    expect(columns.kept).toEqual(columns.derived);
    expect((await projectById(reads(env.directory), back.id))?.items).toBe(3);
  });

  it("shows an item of a repository that isn't here to nobody, its owner too, and lets it be deleted", async () => {
    const { project, here, gone } = await makeFull("Part of it");
    const owner = await sealOf(OWNER);
    const copy = await copyOf(project.id);
    await ok(projectOf(project.id), owner, "DELETE", "/");
    const { id } = await bringBack(copy, ["b5801/" + here.name]);
    const P = projectOf(id);
    const types = async (by: string | undefined): Promise<string[]> =>
      (
        await ok<Projects.FramedItems>(P, by, "GET", "/items?first=50")
      ).page.rows.map((i) => i.content.type);
    expect(await types(owner)).toEqual(["Issue", "Redacted", "DraftIssue"]);
    // A collaborator's role came back; the repositories aren't theirs to read.
    expect(await types(await sealOf(FRIEND))).toEqual([
      "Redacted",
      "Redacted",
      "DraftIssue",
    ]);
    // Private, though it was public when it was copied.
    expect(await statusOf(P, await sealOf(OTHER), "GET", "/")).toBe(404);
    expect(await statusOf(P, undefined, "GET", "/items")).toBe(404);
    await ok(P, owner, "PATCH", "/", { public: true });
    for (const by of [undefined, await sealOf(OTHER)])
      expect(await types(by)).toEqual(["Redacted", "Redacted", "DraftIssue"]);
    // No view or filter finds it by the name of the repository it was in.
    for (const path of ["grid", "page", "roadmap"])
      expect(
        JSON.stringify(
          await ok(P, owner, "GET", `/views/1/${path}?first=50`),
        ).includes(gone.name),
      ).toBe(false);
    const [known = 0, itemId = 0] = column(copy, "items", "item_id").map(
      Number,
    );
    // Its text is asked of a repository nobody made: none comes, and the other's does.
    expect(
      await ok(
        P,
        owner,
        "GET",
        `/items/texts?items=${String(known)},${String(itemId)}`,
      ),
    ).toEqual({ texts: [{ itemId: known, body: "its own words" }] });
    await ok(P, owner, "DELETE", `/items/${String(itemId)}`);
    expect(await types(owner)).toEqual(["Issue", "DraftIssue"]);
  });

  it("names the people of the instance it comes to, and gives no role to one who isn't there", async () => {
    const { project } = await makeFull("Other people");
    const copy = await copyOf(project.id);
    await ok(projectOf(project.id), await sealOf(OWNER), "DELETE", "/");
    const people = copy.tables["people"];
    if (people === undefined) throw new Error("no people");
    const named = (logins: Record<number, string>): Copy => ({
      ...copy,
      tables: {
        ...copy.tables,
        people: {
          ...people,
          rows: people.rows.map((r) => [r[0], logins[Number(r[0])] ?? null]),
        },
      },
    });
    // The collaborator's id is OTHER's there, and whoever made its items is nobody.
    const moved = await bringBack(named({ [FRIEND]: "B5803" }), []);
    const back = await copyOf(moved.id);
    expect(column(back, "collaborators", "login")).toEqual(["b5803"]);
    expect(column(back, "collaborators", "account_id")).toEqual([OTHER]);
    expect(column(back, "items", "creator").map(String)[0]).toContain("ghost");
    expect(column(back, "project", "owner_id")).toEqual([OWNER]);
    await ok(projectOf(moved.id), await sealOf(OWNER), "DELETE", "/");

    const alone = await bringBack(named({}), []);
    expect(column(await copyOf(alone.id), "collaborators", "login")).toEqual(
      [],
    );
  });

  it("gives its teams' roles to the teams of the same slug where it comes back, and none to a team that isn't there", async () => {
    const owner = await sealOf(OWNER);
    const team = async (slug: string): Promise<number> =>
      Number(
        Reflect.get(
          Object(
            await ok(tenantOf(ORG), owner, "POST", "/reach/teams", {
              slug,
              name: slug,
            }),
          ),
          "teamId",
        ),
      );
    const deck = await team("deck");
    const galley = await team("galley");
    const hold = await team("hold");
    const project = await ok<Projects.ProjectVal>(
      tenantOf(ORG),
      owner,
      "POST",
      "/projects",
      { title: "Shared with teams", ownerLogin: "b5804" },
    );
    await ok(projectOf(project.id), owner, "PUT", "/collaborators/teams", {
      teams: [
        { teamId: deck, role: "write" },
        { teamId: galley, role: "read" },
        { teamId: hold, role: "admin" },
      ],
    });
    // Deleted before the export: its role is still the Project's row, and it has no slug.
    await ok(tenantOf(ORG), owner, "DELETE", "/reach/teams/" + String(hold));
    const copy = await copyOf(project.id);
    // Each team by its slug, beside the rows that name it by id.
    expect(copy.tables["teams"]?.rows).toEqual([
      [deck, "deck"],
      [galley, "galley"],
      [hold, null],
    ]);
    expect(
      column(copy, "team_collaborators", "role").sort((a, b) =>
        String(a).localeCompare(String(b)),
      ),
    ).toEqual(["admin", "read", "write"]);
    await ok(projectOf(project.id), owner, "DELETE", "/");
    // Where it comes back, deck is a team of a new id, and galley isn't there.
    for (const id of [deck, galley])
      await ok(tenantOf(ORG), owner, "DELETE", "/reach/teams/" + String(id));
    const deckHere = await team("deck");
    const moved = await bringBack(copy, []);
    // galley, which isn't here, and hold, deleted before the backup.
    expect(moved.unfound["teams"]).toBe(2);
    const back = await copyOf(moved.id);
    expect(column(back, "team_collaborators", "team_id")).toEqual([deckHere]);
    expect(column(back, "team_collaborators", "role")).toEqual(["write"]);
    // The team's page lists it again.
    const listed = await env.directory
      .prepare(
        "SELECT team_id, role FROM project_teams WHERE owner_id = ? AND project_id = ?",
      )
      .bind(ORG, moved.id)
      .all();
    expect(listed.results).toEqual([{ team_id: deckHere, role: "write" }]);
  });

  it("holds the Project as it was when the export started", async () => {
    const { project } = await makeFull("One moment");
    const owner = await sealOf(OWNER);
    const P = projectOf(project.id);
    const copy = await copyOf(project.id, async () => {
      await ok(P, owner, "PATCH", "/", { title: "Renamed since" });
      await ok(P, owner, "POST", "/drafts", { title: "Added since" });
    });
    expect(column(copy, "project", "title")).toEqual(["One moment"]);
    expect(column(copy, "items", "title")).not.toContain("Added since");
  });

  it("is an administrator's alone: no one's own seal, nor another claim of api's, starts or reads one", async () => {
    const { project } = await makeFull("Not for its admins");
    const P = projectOf(project.id);
    const { id } = await ok<Manifest>(
      P,
      await administrator(),
      "POST",
      "/export",
    );
    for (const token of [
      undefined,
      await sealOf(OWNER),
      await administrator("export"),
    ]) {
      for (const [method, path] of [
        ["POST", "/export"],
        ["GET", `/export/${id}`],
        ["GET", `/export/${id}/tables/items`],
        ["DELETE", `/export/${id}`],
        ["POST", "/restore"],
      ] as const)
        expect([401, 403]).toContain(await statusOf(P, token, method, path));
      expect(
        await statusOf(service, token, "POST", "/projects/restore", {}),
      ).not.toBeLessThan(400);
    }
    // A restore is the instance's own: the administrator's claim, which exports, is refused on it.
    // (The Domain's route table doesn't take the claim at all: 401, as for any claim it doesn't name.)
    expect([401, 403]).toContain(
      await statusOf(P, await administrator(), "POST", "/restore"),
    );
    expect(
      await statusOf(
        service,
        await administrator(),
        "POST",
        "/projects/restore",
        {},
      ),
    ).toBe(403);
    // And the administrator's claim opens nothing else of the Project's that a stranger can't read.
    for (const [method, path] of [
      ["PATCH", "/"],
      ["DELETE", "/"],
      ["POST", "/drafts"],
    ] as const)
      expect([401, 403]).toContain(
        await statusOf(P, await administrator(), method, path, {}),
      );
  });

  it("leaves a Project that has the number already as it is", async () => {
    const { project } = await makeFull("Still here");
    const copy = await copyOf(project.id);
    expect(
      await statusOf(service, await restorer(), "POST", "/projects/restore", {
        manifest: copy.manifest,
      }),
    ).toBe(409);
    expect(
      (await projectByNumber(reads(env.directory), "b5801", project.number))
        ?.id,
    ).toBe(project.id);
  });

  it("takes no page once its commit has begun", async () => {
    const { project } = await makeFull("Begun");
    const copy = await copyOf(project.id);
    await ok(projectOf(project.id), await sealOf(OWNER), "DELETE", "/");
    const token = await restorer();
    const { id, restore } = await ok<{ id: number; restore: string }>(
      service,
      token,
      "POST",
      "/projects/restore",
      { manifest: copy.manifest },
    );
    const P = projectOf(id);
    const page = { columns: ["id", "login"], rows: [[OWNER, "b5801"]] };
    const people = `/restore/${restore}/tables/people`;
    // One more by a login nobody here has: left out, and said, so the restore can tell its operator (#475).
    expect(
      await ok(P, token, "POST", people, {
        ...page,
        rows: [...page.rows, [990_001, "nobody-here"]],
      }),
    ).toEqual({ staged: 1, unfound: 1 });
    // Its first call makes the tables, and puts no row in yet.
    expect(
      await ok(P, token, "POST", `/restore/${restore}/commit`),
    ).toMatchObject({ done: false, rows: 0 });
    expect(await statusOf(P, token, "POST", people, page)).toBe(409);
    await ok(P, token, "DELETE", `/restore/${restore}`);
  });

  it("gives up what's left open: an export unread for its hold, and a restore never committed", async () => {
    const { project } = await makeFull("Left open");
    const token = await administrator();
    const P = projectOf(project.id);
    const { id } = await ok<Manifest>(P, token, "POST", "/export");
    // The audit log's copies may have the alarm first: whatever it does, the export still ends.
    await runDurableObjectAlarm(projectDomain(project.id));
    await runInDurableObject(projectDomain(project.id), async (_, state) => {
      expect(await state.storage.getAlarm()).not.toBeNull();
      state.storage.sql.exec("UPDATE exports SET until = 1");
    });
    await runDurableObjectAlarm(projectDomain(project.id));
    expect(await statusOf(P, token, "GET", `/export/${id}`)).toBe(404);

    const copy = await copyOf(project.id);
    await ok(P, await sealOf(OWNER), "DELETE", "/");
    const begun = await ok<{ id: number }>(
      service,
      await restorer(),
      "POST",
      "/projects/restore",
      { manifest: copy.manifest },
    );
    // No Project until it's committed.
    expect(
      await statusOf(projectOf(begun.id), await sealOf(OWNER), "GET", "/"),
    ).toBe(404);
    await runInDurableObject(projectDomain(begun.id), (_, state) => {
      state.storage.sql.exec("UPDATE _r_project SET until = 1");
    });
    await runDurableObjectAlarm(projectDomain(begun.id));
    expect(await projectById(reads(env.directory), begun.id)).toBeUndefined();
    // So it can be begun again.
    expect((await bringBack(copy, [])).rows).toBeGreaterThan(0);
  });

  it("brings a multi-select's value back with the options the copy has, and not at all with none", async () => {
    const { project } = await makeFull("Options going");
    const copy = await copyOf(project.id);
    const page = copy.tables["field_options"];
    if (page === undefined) throw new Error("no options in the copy");
    const name = page.columns.indexOf("name");
    const id = page.columns.indexOf("option_id");
    const api = page.rows.find((r) => r[name] === "API")?.[id];
    expect(api).toBeTypeOf("string");
    const without = (names: readonly string[]): Copy => ({
      ...copy,
      tables: {
        ...copy.tables,
        field_options: {
          ...page,
          rows: page.rows.filter((r) => !names.includes(String(r[name]))),
        },
      },
    });
    const held = async (at: number): Promise<unknown[]> =>
      runInDurableObject(projectDomain(at), (_, state) =>
        state.storage.sql
          .exec<{ text: string }>(
            "SELECT DISTINCT text FROM item_values WHERE kind = 'options'",
          )
          .toArray()
          .map((r) => JSON.parse(r.text) as unknown),
      );
    expect((await held(project.id))[0]).toHaveLength(2);
    await ok(projectOf(project.id), await sealOf(OWNER), "DELETE", "/");
    const some = await bringBack(without(["Web"]), []);
    expect(await held(some.id)).toEqual([[api]]);
    await ok(projectOf(some.id), await sealOf(OWNER), "DELETE", "/");
    const none = await bringBack(without(["Web", "API"]), []);
    expect(await held(none.id)).toEqual([]);
  });

  it("is no Project while its commit is partway, a step a call, and is given up whole", async () => {
    const { project } = await makeFull("Partway");
    const copy = await copyOf(project.id);
    await ok(projectOf(project.id), await sealOf(OWNER), "DELETE", "/");
    const token = await restorer();
    const { id, restore } = await ok<{ id: number; restore: string }>(
      service,
      token,
      "POST",
      "/projects/restore",
      { manifest: copy.manifest },
    );
    const P = projectOf(id);
    for (const t of copy.manifest.tables) {
      const page = copy.tables[t.name];
      if (page === undefined || t.name === "repositories") continue;
      await ok(P, token, "POST", `/restore/${restore}/tables/${t.name}`, {
        columns: page.columns,
        rows: page.rows,
      });
    }
    // The first step builds the object at the export's migrations, and puts in no row.
    expect(
      await ok<{ done: boolean; rows: number }>(
        P,
        token,
        "POST",
        `/restore/${restore}/commit`,
      ),
    ).toMatchObject({ done: false, rows: 0 });
    // Its tables are there, at the export's migrations: still no Project, and a wake doesn't take it
    // for one to bring forward.
    expect(await statusOf(P, await sealOf(OWNER), "GET", "/")).toBe(404);
    await runInDurableObject(projectDomain(id), (_, state) => {
      state.storage.sql.exec("UPDATE _r_project SET until = 1");
    });
    await runDurableObjectAlarm(projectDomain(id));
    expect(await projectById(reads(env.directory), id)).toBeUndefined();
    await runInDurableObject(projectDomain(id), (_, state) => {
      expect(
        state.storage.sql.exec("PRAGMA table_info(items)").toArray(),
      ).toEqual([]);
    });
  });

  it("comes back from a backup made before a chart could be over time, its charts as they were", async () => {
    const { project } = await makeFull("Before Time");
    const copy = await copyOf(project.id);
    const token = await sealOf(OWNER);
    await ok(projectOf(project.id), token, "DELETE", "/");
    const charts = copy.tables["charts"];
    if (charts === undefined) throw new Error("no charts in the copy");
    const after = ["time_range", "time_from", "time_to"];
    const kept = charts.columns.filter((c) => !after.includes(c));
    // Nor could it hold a multi-select's value (projects/25).
    const values = copy.tables["item_values"];
    if (values === undefined) throw new Error("no item values in the copy");
    const kindAt = values.columns.indexOf("kind");
    const single = values.rows.filter((r) => r[kindAt] !== "options");
    // Nor the burn-up's log (projects/26): no tables of it, and no change with a place in it.
    const states = copy.tables["item_states"];
    if (states === undefined) throw new Error("no item states in the copy");
    const unlogged = states.columns.filter((c) => c !== "logged");
    // Nor a team's role (projects/28), nor the list of teams it names.
    const {
      state_log: _log,
      removed_tree: _tree,
      team_collaborators: _teamRoles,
      teams: _teams,
      ...before
    } = copy.tables;
    const old: Copy = {
      manifest: {
        ...copy.manifest,
        // A backup from before charts over time names none of the projects migrations from 24 on.
        migrations: copy.manifest.migrations.filter(
          (m) => !/^projects\/(\d+)$/.test(m) || Number(m.split("/")[1]) < 24,
        ),
        tables: copy.manifest.tables
          .filter(
            (t) =>
              ![
                "state_log",
                "removed_tree",
                "team_collaborators",
                "teams",
              ].includes(t.name),
          )
          .map((t) =>
            t.name === "charts"
              ? { ...t, columns: kept, rows: 1 }
              : t.name === "item_values"
                ? { ...t, rows: single.length }
                : t.name === "item_states"
                  ? { ...t, columns: unlogged }
                  : t,
          ),
      },
      tables: {
        ...before,
        item_values: { ...values, rows: single },
        item_states: {
          ...states,
          columns: unlogged,
          rows: states.rows.map((r) =>
            r.filter((_, i) => unlogged.includes(states.columns[i] ?? "")),
          ),
        },
        charts: {
          columns: kept,
          rows: charts.rows
            .slice(0, 1)
            .map((r) =>
              r.filter((_, i) => kept.includes(charts.columns[i] ?? "")),
            ),
          next: null,
          people: [],
        },
      },
    };
    expect(old.manifest.migrations).not.toEqual(copy.manifest.migrations);
    const { id } = await bringBack(old, []);
    const { charts: read } = await ok<Projects.Insights>(
      projectOf(id),
      token,
      "GET",
      "/insights",
    );
    expect(read).toMatchObject([
      { number: 1, name: "By size", kind: "field", layout: "bar" },
    ]);
  });

  it("is listed with every other, by id", async () => {
    const all = await instanceProjects(reads(env.directory), 0, 500);
    expect(all.next).toBeUndefined();
    expect(all.items.length).toBeGreaterThan(1);
    const first = await instanceProjects(reads(env.directory), 0, 1);
    expect(first.items).toEqual(all.items.slice(0, 1));
    expect(
      (await instanceProjects(reads(env.directory), first.next ?? 0, 500))
        .items,
    ).toEqual(all.items.slice(1));
  });
});
