// A Project whose organization is removed for good (githost/githost#862): what it does when the organization's
// Account tells it to go. The Tenant and the directory are real; auth's job is auth's own test (deletion-end.test.ts).
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { NOBODY } from "@githost/lib/audit";
import * as ProjectsAudit from "../src/projects/projects-audit.ts";
import { PROJECTS_ROUTES } from "../src/projects/projects-routes.ts";
import * as ProjectsSql from "../src/projects/projects-sql.ts";
import { addAccount, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const OWNER = 6801;
const AT = 1_000;
let next = 6810;

const projectOf = (id: number) => env.ProjectDomain.getByName("p" + String(id));
const tenantOf = (id: number) => env.TenantDomain.getByName("t" + String(id));

async function post(
  stub: DurableObjectStub,
  path: string,
  token: string,
  body: unknown,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const res = await stub.fetch("https://do.local" + path, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const said: unknown = text === "" ? null : JSON.parse(text);
  return { status: res.status, body: said };
}

const auth = (purpose: string): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

async function told(
  tenantId: number,
  events: readonly object[],
): Promise<void> {
  const { status } = await post(
    tenantOf(tenantId),
    "/replication/deliver",
    await auth("replication"),
    { stream: { kind: "account", id: tenantId }, events },
  );
  expect(status).toBeLessThan(300);
}

/** An organization of OWNER's, and a Project in it. */
async function made(): Promise<{ readonly org: number; readonly id: number }> {
  const org = next++;
  const login = "gone" + String(org);
  await addAccount(env.directory, { id: org, login });
  await env.directory
    .prepare("UPDATE accounts SET type = 'Organization' WHERE id = ?")
    .bind(org)
    .run();
  await post(tenantOf(org), "/", await auth("construct"), {
    tenantId: org,
    kind: "Organization",
    firstOwner: OWNER,
  });
  await told(org, [
    {
      type: "account/created",
      seq: 1,
      at: 0,
      accountId: org,
      login,
      kind: "Organization",
      ownerId: null,
      name: login,
    },
  ]);
  const { status, body } = await post(
    tenantOf(org),
    "/projects",
    await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "user",
        id: OWNER,
        login: "p" + String(OWNER),
        owner: null,
        chain: [],
        token: null,
        session: null,
        credential: { kind: "signed-in" },
        grantVersion: null,
      },
    }),
    { title: "Plans", ownerLogin: login },
  );
  expect(status).toBe(201);
  return { org, id: Number(Reflect.get(Object(body), "id")) };
}

let seq = 2;
const deleted = (
  org: number,
  mark: { readonly at: number; readonly until: number } | null,
): Promise<void> =>
  told(org, [
    {
      type: "account/deletion",
      seq: seq++,
      at: 1,
      accountId: org,
      deletion: mark === null ? null : { ...mark, by: OWNER },
    },
  ]);

/** What it answers, its status or its answer. */
async function go(id: number, org: number, at = AT): Promise<unknown> {
  const { status, body } = await post(
    projectOf(id),
    "/org-removed",
    await auth("org-removed"),
    { id, org, at },
  );
  return status === 200 ? Reflect.get(Object(body), "answer") : status;
}

/** Its tables here, and its row in the directory. */
async function left(
  id: number,
): Promise<{ readonly tables: number; readonly listed: number }> {
  const tables = await runInDurableObject(projectOf(id), (_o, state) =>
    Number(
      state.storage.sql
        .exec(
          "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'project'",
        )
        .one()["n"],
    ),
  );
  const row = await env.directory
    .prepare("SELECT count(*) AS n FROM projects WHERE id = ?")
    .bind(id)
    .first<{ n: number }>();
  return { tables, listed: row?.n ?? 0 };
}

const HERE = { tables: 1, listed: 1 };
const GONE = { tables: 0, listed: 0 };

beforeAll(async () => {
  await applyDirectory(env.directory);
  await addAccount(env.directory, { id: OWNER, login: "p" + String(OWNER) });
  await post(tenantOf(OWNER), "/", await auth("construct"), {
    tenantId: OWNER,
    kind: "User",
    firstOwner: null,
  });
});

describe("a Project whose organization is removed for good (githost/githost#862)", () => {
  it("stays unless its own Tenant says that this deletion is over", async () => {
    const { org, id } = await made();
    const stays = async (answer: unknown): Promise<void> => {
      expect(await go(id, org)).toBe(answer);
      expect(await left(id)).toEqual(HERE);
    };
    // The organization stands; it was deleted again since; and it has time left.
    await stays(409);
    await deleted(org, { at: AT + 1, until: 2_000 });
    await stays(409);
    await deleted(org, { at: AT, until: Date.now() + 86_400_000 });
    await stays(409);
    // Restored.
    await deleted(org, null);
    await stays(409);
    // Another account's.
    await deleted(org, { at: AT, until: 2_000 });
    expect(await go(id, org + 1)).toBe("not-its");
    expect(await left(id)).toEqual(HERE);
  });

  it("empties itself and leaves the directory, its audit log at the Tenant, within what's declared", async () => {
    const { org, id } = await made();
    await deleted(org, { at: AT, until: 2_000 });
    const used = await ownRowsOf(projectOf(id), async () => {
      expect(await go(id, org)).toBe("gone");
    });
    expect(await left(id)).toEqual(GONE);
    const rows = PROJECTS_ROUTES.find((r) => r.path === "/org-removed")?.rows;
    expect(used.read).toBeLessThanOrEqual(rows?.read ?? 0);
    expect(used.written).toBeLessThanOrEqual(rows?.written ?? 0);
    // Its creator's role there, copied before it went.
    const copied = await runInDurableObject(tenantOf(org), (_o, state) =>
      JSON.stringify(
        state.storage.sql.exec("SELECT * FROM audit_log").toArray(),
      ),
    );
    expect(copied).toContain("project-made");
    // Its alarm went with it.
    expect(
      await runInDurableObject(projectOf(id), (_o, s) => s.storage.getAlarm()),
    ).toBeNull();
  });

  it("leaves the directory when it's told again, having been emptied before it could", async () => {
    const { org, id } = await made();
    await runInDurableObject(projectOf(id), (o) =>
      Reflect.apply(Reflect.get(o, "empty") as () => Promise<void>, o, []),
    );
    expect(await left(id)).toEqual({ tables: 0, listed: 1 });
    // Even then its Tenant has to agree.
    expect(await go(id, org)).toBe(409);
    await deleted(org, { at: AT, until: 2_000 });
    expect(await go(id, org)).toBe("gone");
    expect(await left(id)).toEqual(GONE);
    expect(await go(id, org)).toBe("gone");
  });

  it("waits while its audit log can't reach the Tenant", async () => {
    const { org, id } = await made();
    await deleted(org, { at: AT, until: 2_000 });
    const answer = await runInDurableObject(projectOf(id), async (o, state) => {
      // A role given just now, its entry not copied yet.
      ProjectsAudit.act(
        state.storage,
        { actor: NOBODY, ownerId: org, now: Date.now() },
        () => {
          ProjectsSql.setCollaborators(
            state.storage.sql,
            [{ person: { id: 1, login: "ana", type: "User" }, role: "read" }],
            Date.now(),
          );
        },
      );
      const real: unknown = Reflect.get(o, "env");
      Reflect.set(o, "env", {
        ...Object(real),
        TenantDomain: {
          getByName: (name: string) => ({
            fetch: (url: string, init: RequestInit) =>
              url.endsWith("/audit/copies")
                ? Promise.resolve(new Response(null, { status: 503 }))
                : env.TenantDomain.getByName(name).fetch(url, init),
          }),
        },
      });
      const res = await (o as { fetch(r: Request): Promise<Response> }).fetch(
        new Request("https://do.local/org-removed", {
          method: "POST",
          headers: {
            authorization: "Bearer " + (await auth("org-removed")),
            "content-type": "application/json",
          },
          body: JSON.stringify({ id, org, at: AT }),
        }),
      );
      Reflect.set(o, "env", real);
      return res.json();
    });
    expect(answer).toEqual({ answer: "copying" });
    expect(await left(id)).toEqual(HERE);
    expect(await go(id, org)).toBe("gone");
  });
});
