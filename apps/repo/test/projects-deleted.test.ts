// A deleted Project can be brought back whole for 90 days (githost/githost#885): what it answers meanwhile, what
// it still hears, what comes back, and what goes for good. Tenants, Repos and the directory are real.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { reads } from "@githost/directory/d1";
import { isAgentId } from "@githost/directory/read";
import {
  deletedProjects,
  projectByNumber,
} from "@githost/directory/project-reads";
import type { SqlStorage } from "@cloudflare/workers-types";
import { NOBODY } from "@githost/lib/audit";
import type * as Audit from "@githost/lib/audit";
import type { Principal } from "@githost/lib/claims";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import makerMigration from "../migrations/projects/0037-maker.sql";
import type { ProjectDomain } from "../src/projects/projects-domain.ts";
import { PROJECTS_ROUTES } from "../src/projects/projects-routes.ts";
import * as ProjectsAudit from "../src/projects/projects-audit.ts";
import * as ProjectsSql from "../src/projects/projects-sql.ts";
import type * as Projects from "../src/projects/projects.ts";
import { handleRepoService } from "../src/service.ts";
import { addAccount } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import {
  AT,
  OWNER,
  auth,
  deleted as orgDeleted,
  makeOrg,
  post,
  setUp,
  signedIn,
  tenantOf,
} from "./org-removed-world.ts";
import { declared, rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const WRITER = 6802;
const STRANGER = 6803;
/** An organization's agent. */
const AGENT = 2 ** 40 + 6804;
const LOGIN = "p" + String(OWNER);

const projectOf = (id: number) => env.ProjectDomain.getByName("p" + String(id));
const repoOf = (id: number) => env.RepoDomain.getByName("r" + String(id));

const seal = (sub: Partial<Principal>): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id: OWNER,
      login: LOGIN,
      owner: null,
      chain: [],
      token: null,
      session: null,
      credential: { kind: "signed-in" },
      grantVersion: null,
      ...sub,
    },
  });
const person = (id: number) => seal({ id, login: "p" + String(id) });

interface Answer {
  readonly status: number;
  readonly body: unknown;
}

async function call(
  stub: DurableObjectStub,
  token: string | undefined,
  method: string,
  path: string,
  body?: unknown,
): Promise<Answer> {
  const res = await stub.fetch("https://do.local" + path, {
    method,
    headers: {
      ...(token === undefined ? {} : { Authorization: "Bearer " + token }),
      "Content-Type": "application/json",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, body: text === "" ? null : JSON.parse(text) };
}

async function ok<T>(answer: Promise<Answer>): Promise<T> {
  const { status, body } = await answer;
  if (status >= 300)
    throw new Error(String(status) + " " + JSON.stringify(body));
  return body as T;
}

async function makeProject(
  title: string,
  owner: { readonly id: number; readonly login: string } = {
    id: OWNER,
    login: LOGIN,
  },
): Promise<Projects.ProjectVal> {
  const { status, body } = await post(
    tenantOf(owner.id),
    "/projects",
    await signedIn(),
    { title, ownerLogin: owner.login },
  );
  expect(status).toBe(201);
  return body as Projects.ProjectVal;
}

let names = 0;
async function makeRepo(): Promise<{ id: number; name: string }> {
  const name = "kept-" + String(names++);
  const token = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "create", on: await signedIn() },
  });
  const res = await handleRepoService(
    new Request("https://repo/repos", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        owner: { id: OWNER },
        name,
        visibility: "private",
      }),
    }),
    env,
  );
  const made: unknown = await res.json();
  if (res.status !== 201) throw new Error(JSON.stringify(made));
  return { id: Number(Reflect.get(Object(made), "repoId")), name };
}

const alarmOf = (id: number): Promise<number | null> =>
  runInDurableObject(projectOf(id), (_o, state) => state.storage.getAlarm());

/** Its calls to Tenants go through `via`, which may answer them itself or go `on`; until what this answers is called. */
async function through(
  P: DurableObjectStub,
  via: (url: string, on: () => Promise<Response>) => Promise<Response>,
): Promise<() => Promise<void>> {
  const real = await runInDurableObject(P, (o) => {
    const was: unknown = Reflect.get(o, "env");
    Reflect.set(o, "env", {
      ...Object(was),
      TenantDomain: {
        getByName: (name: string) => ({
          fetch: (url: string, init: RequestInit) =>
            via(url, () => env.TenantDomain.getByName(name).fetch(url, init)),
        }),
      },
    });
    return was;
  });
  return () =>
    runInDurableObject(P, (o) => {
      Reflect.set(o, "env", real);
    });
}

/** AGENT, made by an organization and given all of its repositories. */
async function grantAgent(org: number): Promise<void> {
  const { status } = await post(
    tenantOf(org),
    "/replication/deliver",
    await auth("replication"),
    {
      stream: { kind: "account", id: AGENT },
      events: [
        {
          type: "account/created",
          seq: 1,
          at: 0,
          accountId: AGENT,
          login: "tidy",
          kind: "Bot",
          ownerId: org,
          name: "",
        },
        {
          type: "account/standing",
          seq: 2,
          at: 0,
          accountId: AGENT,
          version: 0,
          state: "live",
          stopped: null,
          given: { role: "write", repos: "all" },
        },
      ],
    },
  );
  expect(status).toBeLessThan(300);
}

/** Somebody given a role on it. */
async function give(
  P: DurableObjectStub,
  id: number,
  role: Projects.ProjectRole,
): Promise<void> {
  await ok(
    call(P, await signedIn(), "PUT", "/collaborators", {
      collaborators: [
        {
          id,
          login: "p" + String(id),
          type: isAgentId(id) ? "Bot" : "User",
          role,
        },
      ],
    }),
  );
}

/** Its alarm, now. */
async function ring(id: number): Promise<void> {
  await runInDurableObject(projectOf(id), async (_o, state) => {
    await state.storage.setAlarm(Date.now() + 60_000);
  });
  await runDurableObjectAlarm(projectOf(id));
}

/** The Project's alarm once the directory's next try is due. */
async function tryNow(id: number): Promise<void> {
  await runInDurableObject(projectOf(id), (o: ProjectDomain) => {
    o.sql.exec("UPDATE project SET list_at = 0");
  });
  await ring(id);
}

/** As though it was deleted this long ago. */
const deletedAgo = (id: number, ms: number): Promise<void> =>
  runInDurableObject(projectOf(id), (o: ProjectDomain) => {
    const d = ProjectsSql.selectDeletion(o.sql);
    if (d === undefined) throw new Error("not deleted");
    o.sql.exec("DROP TRIGGER audit_project_deleted_au");
    ProjectsSql.setDeleted(o.sql, Date.now() - ms, d.by);
  });

/** How many tables its object has. */
const tablesOf = (id: number): Promise<number> =>
  runInDurableObject(projectOf(id), (_o, state) =>
    Number(
      state.storage.sql
        .exec(
          "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'project'",
        )
        .one()["n"],
    ),
  );

/** The directory's rows of it, whole, but for when it was last changed. */
async function listing(id: number): Promise<unknown> {
  const all = async (sql: string) =>
    (await env.directory.prepare(sql).bind(id).all()).results;
  return {
    row: await all(
      "SELECT id, owner_id, number, title, public, closed, items, fields, created_at FROM projects WHERE id = ?",
    ),
    deleted: await all("SELECT id FROM deleted_projects WHERE id = ?"),
    links: await all("SELECT repo_id FROM project_links WHERE project_id = ?"),
  };
}

/** The directory refusing what `table` is written, until it's back. */
async function away(id: number, table: string): Promise<() => Promise<void>> {
  const name = "away_" + table + "_" + String(id);
  await env.directory
    .prepare(
      `CREATE TRIGGER ${name} BEFORE INSERT ON ${table} WHEN new.id = ${String(id)} BEGIN SELECT RAISE(ABORT, 'away'); END`,
    )
    .run();
  return async () => {
    await env.directory.prepare("DROP TRIGGER " + name).run();
  };
}

/** The owner's Tenant's audit log of it: who did it, and what it was before and after. */
const logOf = (ownerId: number, id: number): Promise<unknown[]> =>
  runInDurableObject(tenantOf(ownerId), (_o, state) =>
    state.storage.sql
      .exec<{ entry: string }>("SELECT entry FROM audit_log ORDER BY seq")
      .toArray()
      .map((r) => JSON.parse(r.entry) as Audit.Entry)
      .filter((e) => e.what === "project" && e.on.id === id)
      .map((e) => [e.by?.id ?? e.from?.why, e.before, e.after]),
  );

beforeAll(async () => {
  await setUp();
  for (const id of [WRITER, STRANGER]) {
    await addAccount(env.directory, { id, login: "p" + String(id) });
    await post(tenantOf(id), "/", await auth("construct"), {
      tenantId: id,
      kind: "User",
      firstOwner: null,
    });
  }
});

describe("a deleted Project (githost/githost#885)", () => {
  it("answers no route but those marked for it, the same as one that never was", async () => {
    const owner = await signedIn();
    const p = await makeProject("Closed doors");
    const P = projectOf(p.id);
    // Public, so that a reader's answer would be a 200 or a 403 where it was let through.
    await ok(call(P, owner, "PATCH", "/", { public: true }));
    await give(P, WRITER, "write");
    await ok(call(P, owner, "DELETE", "/"));
    const never = projectOf(999_999);
    const open = PROJECTS_ROUTES.filter((r) => r.whileDeleted === true).map(
      (r) => r.method + " " + r.path,
    );
    expect(open).toEqual([
      "GET /deleted",
      "POST /restore",
      "DELETE /deleted",
      "POST /org-removed",
      "PUT /items/offer",
      "PUT /items/facts",
      "PUT /items/held",
      "PUT /items/deleted",
    ]);
    const callers = {
      owner,
      writer: await person(WRITER),
      stranger: await person(STRANGER),
      nobody: undefined,
    };
    for (const route of PROJECTS_ROUTES) {
      const key = route.method + " " + route.path;
      if (key === "POST /") continue;
      const path = route.path.replace(/:\w+(\([^)]*\))?/g, "1");
      const body =
        route.method === "GET" || route.method === "DELETE" ? undefined : {};
      for (const [who, token] of Object.entries(callers)) {
        if (who === "owner" && open.includes(key)) continue;
        const [here, there] = await Promise.all([
          call(P, token, route.method, path, body),
          call(never, token, route.method, path, body),
        ]);
        expect([key, who, here]).toEqual([key, who, there]);
      }
    }
    const said = await ok<Projects.DeletedProjectVal>(
      call(P, owner, "GET", "/deleted"),
    );
    expect(said).toMatchObject({
      id: p.id,
      number: p.number,
      title: "Closed doors",
      deletedBy: { id: OWNER, login: LOGIN, type: "User" },
      restorableUntil: said.deletedAt + RESTORE_WINDOW_MS,
    });
    // And one that's there has nothing to say of a deletion.
    await ok(call(P, owner, "POST", "/restore"));
    for (const [method, path] of [
      ["GET", "/deleted"],
      ["POST", "/restore"],
      ["DELETE", "/deleted"],
    ] as const)
      expect((await call(P, owner, method, path)).status).toBe(404);
  });

  it("comes back whole: its fields, values, views, drafts, updates, workflows, access and links, and its log says who", async () => {
    const owner = await signedIn();
    const p = await makeProject("Whole");
    const P = projectOf(p.id);
    const repo = await makeRepo();
    await ok(call(P, owner, "PUT", "/links/" + String(repo.id)));
    const { field } = await ok<Projects.FramedField>(
      call(P, owner, "POST", "/fields", { name: "Points", dataType: "NUMBER" }),
    );
    const { item } = await ok<Projects.FramedItem>(
      call(P, owner, "POST", "/drafts", { title: "Think", body: "hard" }),
    );
    await ok(
      call(P, owner, "PATCH", "/items/" + String(item.itemId), {
        values: [{ fieldId: field.fieldId, value: { number: 5 } }],
      }),
    );
    const dump = () =>
      runInDurableObject(P, (o: ProjectDomain, state) =>
        Object.fromEntries(
          state.storage.sql
            .exec<{ name: string }>(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'audit%' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'",
            )
            .toArray()
            .map(({ name }) => [
              name,
              o.sql
                .exec(`SELECT * FROM "${name}"`)
                .toArray()
                .map((r) => ({ ...r, list_at: 0 })),
            ]),
        ),
      );
    await ring(p.id);
    const [was, listed] = [await dump(), await listing(p.id)];
    const removed = await ok<Projects.ProjectRemoved>(
      call(P, owner, "DELETE", "/"),
    );
    expect(removed.items).toBe(1);
    expect(await listing(p.id)).toMatchObject({
      row: [],
      deleted: [{ id: p.id }],
    });
    // Its alarm changes nothing, and is set for the day it ends.
    await ring(p.id);
    expect(await alarmOf(p.id)).toBe(removed.restorableUntil);
    const back = await ok<Projects.ProjectSaved>(
      call(P, owner, "POST", "/restore"),
    );
    expect([back.title, back.listed]).toEqual(["Whole", true]);
    expect(await dump()).toEqual(was);
    expect(await listing(p.id)).toEqual(listed);
    await ring(p.id);
    expect(await logOf(OWNER, p.id)).toEqual([
      [OWNER, { deleted: false }, { deleted: true }],
      [OWNER, { deleted: true }, { deleted: false }],
    ]);
  });

  it("is listed once and right, when the directory missed its deletion and it was restored before the alarm", async () => {
    const owner = await signedIn();
    const p = await makeProject("Missed");
    const P = projectOf(p.id);
    const repo = await makeRepo();
    await ok(call(P, owner, "PUT", "/links/" + String(repo.id)));
    const was = await listing(p.id);
    let back = await away(p.id, "deleted_projects");
    await ok(call(P, owner, "DELETE", "/"));
    expect(await listing(p.id)).toEqual(was);
    await back();
    await ok(call(P, owner, "POST", "/restore"));
    await tryNow(p.id);
    expect(await listing(p.id)).toEqual(was);

    // The deletion missed and told by the alarm; then the restore missed, and told by it.
    back = await away(p.id, "deleted_projects");
    await ok(call(P, owner, "DELETE", "/"));
    await back();
    await tryNow(p.id);
    expect(await listing(p.id)).toMatchObject({
      row: [],
      deleted: [{ id: p.id }],
    });
    back = await away(p.id, "projects");
    const saved = await ok<Projects.ProjectSaved>(
      call(P, owner, "POST", "/restore"),
    );
    expect(saved.listed).toBe(false);
    await ok(call(P, owner, "POST", "/drafts", { title: "Meanwhile" }));
    await back();
    await tryNow(p.id);
    const now = (await listing(p.id)) as { row: { items: number }[] };
    expect(now).toMatchObject({ deleted: [], links: [{ repo_id: repo.id }] });
    expect(now.row.map((r) => r.items)).toEqual([1]);
  });

  it("goes on hearing its issues: one closed, one deleted and one added by itself meanwhile", async () => {
    const owner = await signedIn();
    const p = await makeProject("Listening");
    const P = projectOf(p.id);
    const repo = await makeRepo();
    const R = repoOf(repo.id);
    const at = { repoId: repo.id, owner: LOGIN, repo: repo.name };
    const open = async (title: string) =>
      (
        await ok<{ number: number }>(
          call(R, owner, "POST", "/issues", { title, body: "" }),
        )
      ).number;
    const add = async (number: number) =>
      (
        await ok<Projects.FramedItem>(
          call(P, owner, "POST", "/items", { ...at, number }),
        )
      ).item.itemId;
    const closing = await open("Closing");
    const deleting = await open("Deleting");
    const closed = await add(closing);
    const left = await add(deleting);
    await ok(
      call(P, owner, "POST", "/workflows/auto-add", {
        ...at,
        name: "All of it",
        enabled: true,
        filter: "is:issue",
      }),
    );
    await ok(call(P, owner, "DELETE", "/"));
    await ok(
      call(R, owner, "PATCH", "/issues/" + String(closing), {
        state: "closed",
      }),
    );
    await ok(call(R, owner, "DELETE", "/issues/" + String(deleting)));
    const added = await open("New");
    for (let i = 0; i < 4; i++) await runDurableObjectAlarm(R);
    await ok(call(P, owner, "POST", "/restore"));
    const { page } = await ok<{ page: Projects.Page<Projects.ItemVal> }>(
      call(P, owner, "GET", "/items?first=100"),
    );
    const facts = page.rows.map((i) =>
      i.content.type === "Issue"
        ? [i.content.facts.number, i.content.facts.state]
        : [i.itemId],
    );
    expect(facts).toEqual([
      [closing, "closed"],
      [added, "open"],
    ]);
    expect(page.rows.map((i) => i.itemId)).toContain(closed);
    expect(page.rows.map((i) => i.itemId)).not.toContain(left);
  });

  it("is restored until its 90 days are over, and not after, though the alarm is late", async () => {
    const owner = await signedIn();
    const p = await makeProject("Ninety days");
    const P = projectOf(p.id);
    await ok(call(P, owner, "DELETE", "/"));
    await deletedAgo(p.id, RESTORE_WINDOW_MS - 60_000);
    await ring(p.id);
    expect(await tablesOf(p.id)).toBe(1);
    await ok(call(P, owner, "POST", "/restore"));
    await ok(call(P, owner, "DELETE", "/"));
    await runInDurableObject(P, (o: ProjectDomain) => {
      ProjectsSql.setDeleted(o.sql, Date.now() - RESTORE_WINDOW_MS, {
        id: OWNER,
        login: LOGIN,
        type: "User",
      });
    });
    expect((await call(P, owner, "GET", "/deleted")).status).toBe(404);
    expect((await call(P, owner, "POST", "/restore")).status).toBe(404);
    for (let i = 0; i < 3 && (await tablesOf(p.id)) > 0; i++) await ring(p.id);
    expect(await tablesOf(p.id)).toBe(0);
    expect(await alarmOf(p.id)).toBeNull();
    expect(await listing(p.id)).toEqual({ row: [], deleted: [], links: [] });
    expect((await logOf(OWNER, p.id)).at(-1)).toEqual([
      "window-ended",
      { deleted: true },
      null,
    ]);
  });

  it("is deleted for good by a person who is its admin, never an agent or a narrower token, and nothing restores it from then", async () => {
    const owner = await signedIn();
    const { org, login } = await makeOrg();
    const p = await makeProject("For good", { id: org, login });
    const P = projectOf(p.id);
    await grantAgent(org);
    await give(P, AGENT, "admin");
    await ok(call(P, owner, "DELETE", "/"));
    // The organization's agent, an admin here: it may restore the Project, and not end it.
    const token = {
      id: "t1",
      scopes: { organization_projects: "write" },
      repos: "all",
      refs: null,
      paths: null,
      expiresAt: null,
      agentsOrg: null,
    } as const;
    const agent = await seal({
      kind: "agent",
      id: AGENT,
      login: login + "/tidy",
      owner: org,
      chain: [OWNER],
      token,
      grantVersion: 0,
    });
    const narrow = await seal({
      token,
      credential: { kind: "token", id: "t2", expiresAt: null },
    });
    for (const by of [agent, narrow]) {
      expect(await call(P, by, "DELETE", "/deleted")).toMatchObject({
        status: 403,
        body: { type: "sign-in-required" },
      });
      await ok(call(P, by, "POST", "/restore"));
      await ok(call(P, by, "DELETE", "/"));
    }
    expect(
      (await call(P, await person(STRANGER), "DELETE", "/deleted")).status,
    ).toBe(404);
    expect(await tablesOf(p.id)).toBe(1);

    // Its log can't be sent yet: it's going all the same, and waits for that alone.
    const back = await through(P, (url, on) =>
      url.endsWith("/audit/copies")
        ? Promise.resolve(new Response(null, { status: 503 }))
        : on(),
    );
    await ok(call(P, owner, "DELETE", "/deleted"));
    await ring(p.id);
    expect(await tablesOf(p.id)).toBe(1);
    expect(await alarmOf(p.id)).toBeGreaterThan(Date.now());
    for (const [method, path] of [
      ["GET", "/deleted"],
      ["POST", "/restore"],
      ["DELETE", "/deleted"],
    ] as const)
      expect((await call(P, owner, method, path)).status).toBe(404);
    expect(await listing(p.id)).toEqual({ row: [], deleted: [], links: [] });
    await back();
    await ring(p.id);
    expect(await tablesOf(p.id)).toBe(0);
    const log = await logOf(org, p.id);
    expect(log.slice(0, 3)).toEqual([
      [OWNER, { deleted: false }, { deleted: true }],
      [AGENT, { deleted: true }, { deleted: false }],
      [AGENT, { deleted: false }, { deleted: true }],
    ]);
    expect(log.at(-1)).toEqual([OWNER, { deleted: true }, null]);
  });

  it("is judged as it is once its owner has answered, whatever came first", async () => {
    const owner = await signedIn();
    const p = await makeProject("Overtaken");
    const P = projectOf(p.id);
    const by = { id: OWNER, login: LOGIN, type: "User" } as const;
    /** What `method path` answers when `first` lands while it waits on the owner's Tenant. */
    const overtaken = async (
      first: (sql: SqlStorage) => void,
      method: string,
      path: string,
      body?: unknown,
    ): Promise<number> => {
      let landed = false;
      const [sql, storage] = await runInDurableObject(
        P,
        (o: ProjectDomain, state) => [o.sql, state.storage] as const,
      );
      const back = await through(P, async (url, on) => {
        const answer = await on();
        if (!landed && url.endsWith("/projects/standing")) {
          landed = true;
          ProjectsAudit.act(
            storage,
            { actor: NOBODY, ownerId: OWNER, now: Date.now() },
            () => {
              first(sql);
            },
          );
        }
        return answer;
      });
      const { status } = await call(P, owner, method, path, body);
      await back();
      expect(landed).toBe(true);
      return status;
    };
    const remove = (sql: SqlStorage) => {
      ProjectsSql.setDeleted(sql, Date.now(), by);
    };
    const { setRestored, setEnding } = ProjectsSql;
    expect(await overtaken(remove, "PATCH", "/", { title: "Late" })).toBe(404);
    expect(await overtaken(setRestored, "DELETE", "/deleted")).toBe(404);
    const { project } = await ok<Projects.ProjectView>(
      call(P, owner, "GET", "/"),
    );
    expect(project.title).toBe("Overtaken");
    expect(await overtaken(remove, "DELETE", "/")).toBe(404);
    expect(await overtaken(setEnding, "POST", "/restore")).toBe(404);
  });

  it("goes with its organization, deleted or not", async () => {
    const owner = await signedIn();
    const { org, login } = await makeOrg();
    const p = await makeProject("Going too", { id: org, login });
    await ok(call(projectOf(p.id), owner, "DELETE", "/"));
    await orgDeleted(org, { at: AT, until: 2_000 });
    const { body } = await post(
      projectOf(p.id),
      "/org-removed",
      await auth("org-removed"),
      { id: p.id, org, at: AT },
    );
    expect(body).toEqual({ answer: "gone" });
    expect(await tablesOf(p.id)).toBe(0);
    expect(await listing(p.id)).toEqual({ row: [], deleted: [], links: [] });
  });

  it("keeps its number, and who deleted it is in its owner's list", async () => {
    const owner = await signedIn();
    const p = await makeProject("Numbered");
    await ok(call(projectOf(p.id), owner, "DELETE", "/"));
    const next = await makeProject("Next");
    expect(next.number).toBe(p.number + 1);
    const r = reads(env.directory);
    expect(await projectByNumber(r, LOGIN, p.number)).toBeUndefined();
    const { items } = await deletedProjects(r, OWNER, undefined, 1);
    expect(items[0]).toMatchObject({ id: p.id, deletedByLogin: LOGIN });
  });

  it("is deleted, read and restored within the rows declared", async () => {
    const owner = await signedIn();
    const p = await makeProject("Rows");
    const P = projectOf(p.id);
    for (const [method, path] of [
      ["DELETE", "/"],
      ["GET", "/deleted"],
      ["POST", "/restore"],
      ["DELETE", "/"],
      ["DELETE", "/deleted"],
    ] as const) {
      const used = await rowsOf(P, () => ok(call(P, owner, method, path)));
      const most = declared(PROJECTS_ROUTES, method, path);
      expect([method + path, used.read <= most.read, used]).toEqual([
        method + path,
        true,
        used,
      ]);
      expect([method + path, used.written <= most.written, used]).toEqual([
        method + path,
        true,
        used,
      ]);
    }
  });
});

describe("who made a Project (githost/githost#885)", () => {
  it("is listed for one an agent made, from the start and once told of one made before, there and deleted", async () => {
    const { org, login } = await makeOrg();
    await grantAgent(org);
    const agent = await seal({
      kind: "agent",
      id: AGENT,
      login: login + "/tidy",
      owner: org,
      chain: [OWNER],
      token: {
        id: "t1",
        scopes: { organization_projects: "write" },
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
      grantVersion: 0,
    });
    const makerOf = async (id: number, table = "projects") =>
      (
        await env.directory
          .prepare(`SELECT maker_id FROM ${table} WHERE id = ?`)
          .bind(id)
          .first<{ maker_id: number | null }>()
      )?.maker_id;
    const mine = await makeProject("A person's", { id: org, login });
    const { status, body } = await post(tenantOf(org), "/projects", agent, {
      title: "Its agent's",
      ownerLogin: login,
    });
    expect(status).toBe(201);
    const { id } = body as Projects.ProjectVal;
    expect(await makerOf(id)).toBe(AGENT);
    expect(await makerOf(mine.id)).toBeNull();
    // As one made before the directory had the column, once its migration has run.
    for (const p of [id, mine.id]) {
      await ring(p);
      await env.directory
        .prepare("UPDATE projects SET maker_id = NULL WHERE id = ?")
        .bind(p)
        .run();
      await runInDurableObject(projectOf(p), (o: ProjectDomain) => {
        o.sql.exec(makerMigration);
      });
      await ring(p);
    }
    expect(await makerOf(id)).toBe(AGENT);
    expect(await makerOf(mine.id)).toBeNull();
    const owner = await signedIn();
    await ok(call(projectOf(id), owner, "DELETE", "/"));
    expect(await makerOf(id, "deleted_projects")).toBe(AGENT);
    expect(
      (
        await ok<Projects.DeletedProjectVal>(
          call(projectOf(id), owner, "GET", "/deleted"),
        )
      ).creator,
    ).toMatchObject({ id: AGENT, type: "Bot" });
    await ok(call(projectOf(id), owner, "POST", "/restore"));
    expect(await makerOf(id)).toBe(AGENT);
  });
});

describe("a deleted field (githost/githost#885)", () => {
  const field = (P: DurableObjectStub, token: string, name: string) =>
    ok<Projects.FramedField>(
      call(P, token, "POST", "/fields", { name, dataType: "NUMBER" }),
    ).then((f) => f.field.fieldId);
  const listed = (P: DurableObjectStub, token: string) =>
    ok<Projects.DeletedFields>(call(P, token, "GET", "/fields/deleted")).then(
      (d) => d.deleted,
    );
  /** As though every field deleted was this long ago. */
  const fieldsAgo = (id: number, ms: number) =>
    runInDurableObject(projectOf(id), (o: ProjectDomain) => {
      o.sql.exec("UPDATE deleted_fields SET deleted_at = ?", Date.now() - ms);
      ProjectsSql.forget(o.sql);
    });

  it("comes back with its values, to whoever can edit the Project", async () => {
    const owner = await signedIn();
    const writer = await person(WRITER);
    const p = await makeProject("Fields");
    const P = projectOf(p.id);
    await give(P, WRITER, "write");
    const points = await field(P, owner, "Points");
    await field(P, owner, "After");
    const { item } = await ok<Projects.FramedItem>(
      call(P, owner, "POST", "/drafts", { title: "Think", body: "" }),
    );
    const at = "/items/" + String(item.itemId);
    await ok(
      call(P, owner, "PATCH", at, {
        values: [{ fieldId: points, value: { number: 5 } }],
      }),
    );
    const read = () => ok<Projects.FramedItem>(call(P, owner, "GET", at));
    const was = await read();
    const gone = await ok<Projects.FieldRemoved>(
      call(P, writer, "DELETE", "/fields/" + String(points)),
    );
    expect((await read()).item.values).toEqual([]);
    await ring(p.id);
    await ring(p.id);
    expect(await listed(P, writer)).toEqual([
      {
        fieldId: points,
        name: "Points",
        dataType: "NUMBER",
        deletedAt: gone.restorableUntil - RESTORE_WINDOW_MS,
        deletedBy: expect.objectContaining({ id: WRITER }) as unknown,
        restorableUntil: gone.restorableUntil,
      },
    ]);
    expect(await alarmOf(p.id)).toBe(gone.restorableUntil);
    for (const [method, path] of [
      ["GET", "/fields/deleted"],
      ["POST", "/fields/" + String(points) + "/restore"],
      ["DELETE", "/fields/" + String(points) + "/deleted"],
    ] as const)
      expect((await call(P, await person(STRANGER), method, path)).status).toBe(
        404,
      );
    const back = await ok<Projects.FieldRestored>(
      call(P, writer, "POST", "/fields/" + String(points) + "/restore"),
    );
    expect([back.was, back.field.name]).toEqual(["Points", "Points"]);
    const now = await read();
    expect(now.item.values).toEqual(was.item.values);
    expect(now.fields.map((f) => f.name)).toEqual(
      was.fields.map((f) => f.name),
    );
    expect(await listed(P, writer)).toEqual([]);

    // Its name taken meanwhile, twice.
    for (const name of ["Points (restored)", "Points (restored 2)"]) {
      await ok(call(P, writer, "DELETE", "/fields/" + String(points)));
      if (name === "Points (restored)") await field(P, owner, "points");
      else await field(P, owner, "Points (restored)");
      await runInDurableObject(P, (o: ProjectDomain) => {
        o.sql.exec("UPDATE deleted_fields SET name = 'Points'");
        ProjectsSql.forget(o.sql);
      });
      const again = await ok<Projects.FieldRestored>(
        call(P, writer, "POST", "/fields/" + String(points) + "/restore"),
      );
      expect([again.was, again.field.name]).toEqual(["Points", name]);
    }

    await ok(call(P, writer, "DELETE", "/fields/" + String(points)));
    await ok(
      call(P, writer, "DELETE", "/fields/" + String(points) + "/deleted"),
    );
    expect(await listed(P, writer)).toEqual([]);
    expect(
      (await call(P, writer, "POST", "/fields/" + String(points) + "/restore"))
        .status,
    ).toBe(404);
  });

  it("is restored by an agent that can edit the Project, which can't end it sooner", async () => {
    const owner = await signedIn();
    const { org, login } = await makeOrg();
    const p = await makeProject("Its fields", { id: org, login });
    const P = projectOf(p.id);
    await grantAgent(org);
    await give(P, AGENT, "write");
    const agent = await seal({
      kind: "agent",
      id: AGENT,
      login: login + "/tidy",
      owner: org,
      chain: [OWNER],
      token: {
        id: "t1",
        scopes: { organization_projects: "write" },
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
      grantVersion: 0,
    });
    const at = "/fields/" + String(await field(P, owner, "Points"));
    await ok(call(P, agent, "DELETE", at));
    expect(await call(P, agent, "DELETE", at + "/deleted")).toMatchObject({
      status: 403,
      body: { type: "sign-in-required" },
    });
    await ok(call(P, agent, "POST", at + "/restore"));
    expect(await listed(P, agent)).toEqual([]);
  });

  it("goes for good with its values once its 90 days are over, and can't be restored though the alarm is late", async () => {
    const owner = await signedIn();
    const p = await makeProject("Over");
    const P = projectOf(p.id);
    const points = await field(P, owner, "Points");
    const { item } = await ok<Projects.FramedItem>(
      call(P, owner, "POST", "/drafts", { title: "Think", body: "" }),
    );
    await ok(
      call(P, owner, "PATCH", "/items/" + String(item.itemId), {
        values: [{ fieldId: points, value: { number: 5 } }],
      }),
    );
    await ok(call(P, owner, "DELETE", "/fields/" + String(points)));
    const left = () =>
      runInDurableObject(P, (o: ProjectDomain) => [
        o.sql.exec("SELECT 1 FROM deleted_fields").toArray().length,
        o.sql
          .exec("SELECT 1 FROM item_values WHERE field_id = ?", points)
          .toArray().length,
      ]);
    await fieldsAgo(p.id, RESTORE_WINDOW_MS - 60_000);
    await ring(p.id);
    expect(await left()).toEqual([1, 1]);
    await fieldsAgo(p.id, RESTORE_WINDOW_MS);
    expect(await listed(P, owner)).toEqual([]);
    expect(
      (await call(P, owner, "POST", "/fields/" + String(points) + "/restore"))
        .status,
    ).toBe(404);
    await ring(p.id);
    await ring(p.id);
    expect(await left()).toEqual([0, 0]);
  });

  it("keeps at most 20, saying who can make room, and comes back only where there's room for a field", async () => {
    const owner = await signedIn();
    const p = await makeProject("Room");
    const P = projectOf(p.id);
    const first = await field(P, owner, "First");
    await ok(call(P, owner, "DELETE", "/fields/" + String(first)));
    for (let i = 1; i < 20; i++)
      await ok(
        call(
          P,
          owner,
          "DELETE",
          "/fields/" + String(await field(P, owner, "F" + String(i))),
        ),
      );
    const more = await field(P, owner, "More");
    const full = await call(P, owner, "DELETE", "/fields/" + String(more));
    expect(full.status).toBe(422);
    expect(JSON.stringify(full.body)).toContain("a person who can edit");
    await runInDurableObject(P, (o: ProjectDomain) => {
      for (let i = ProjectsSql.countFields(o.sql); i < 50; i++)
        ProjectsSql.insertField(
          o.sql,
          {
            name: "N" + String(i),
            dataType: "NUMBER",
            options: [],
            iteration: null,
          },
          AT,
        );
    });
    const none = await call(
      P,
      owner,
      "POST",
      "/fields/" + String(first) + "/restore",
    );
    expect(none.status).toBe(422);
    expect(JSON.stringify(none.body)).toContain("at most 50 fields");
  });
});
