// A Project whose organization is removed for good (githost/githost#862): what it does when the organization's
// Account tells it to go. The Tenant and the directory are real; auth's job is auth's own test (deletion-end.test.ts).
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { NOBODY } from "@githost/lib/audit";
import * as ProjectsAudit from "../src/projects/projects-audit.ts";
import { PROJECTS_ROUTES } from "../src/projects/projects-routes.ts";
import * as ProjectsSql from "../src/projects/projects-sql.ts";
import {
  AT,
  auth,
  deleted,
  makeOrg,
  post,
  setUp,
  signedIn,
  tenantOf,
} from "./org-removed-world.ts";
import { ownRowsOf } from "./rows-of.ts";

const projectOf = (id: number) => env.ProjectDomain.getByName("p" + String(id));

/** An organization of OWNER's, and a Project in it. */
async function made(): Promise<{ readonly org: number; readonly id: number }> {
  const { org, login } = await makeOrg();
  const { status, body } = await post(
    tenantOf(org),
    "/projects",
    await signedIn(),
    { title: "Plans", ownerLogin: login },
  );
  expect(status).toBe(201);
  return { org, id: Number(Reflect.get(Object(body), "id")) };
}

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

beforeAll(setUp);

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
