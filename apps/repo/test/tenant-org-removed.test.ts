// An organization's own Tenant, the last to go when it's removed for good (githost/githost#862). Everything here is
// real but auth's job, which is auth's own test (deletion-end.test.ts).
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { TENANT_ROUTES } from "../src/tenant/tenant-routes.ts";
import {
  AT,
  OWNER,
  auth,
  deleted,
  makeOrg,
  post,
  setUp,
  tenantOf,
} from "./org-removed-world.ts";
import { ownRowsOf } from "./rows-of.ts";

const OVER = { at: AT, until: 2_000 };

beforeAll(setUp);

async function go(org: number, at = AT): Promise<unknown> {
  const { status, body } = await post(
    tenantOf(org),
    "/org-removed",
    await auth("org-removed"),
    { org, at },
  );
  return status === 200 ? Reflect.get(Object(body), "answer") : status;
}
/** What OWNER's own Tenant keeps of a place at `org`. */
const placeAt = (org: number): Promise<number> =>
  runInDurableObject(tenantOf(OWNER), (_o, state) =>
    Number(
      state.storage.sql
        .exec("SELECT count(*) AS n FROM sources WHERE source_id = ?", org)
        .one()["n"],
    ),
  );
async function settle(org: number): Promise<void> {
  for (let i = 0; i < 20; i++)
    if (!(await runDurableObjectAlarm(tenantOf(org)))) return;
}
const directory = async (org: number): Promise<number> => {
  const row = await env.directory
    .prepare(
      "SELECT (SELECT count(*) FROM org_owners WHERE org_id = ?1) + (SELECT count(*) FROM org_owners_told WHERE org_id = ?1) + (SELECT count(*) FROM project_numbers WHERE owner_id = ?1) + (SELECT count(*) FROM blocks WHERE owner_id = ?1) AS n",
    )
    .bind(org)
    .first<{ n: number }>();
  return row?.n ?? 0;
};
const rows = TENANT_ROUTES.find((r) => r.path === "/org-removed")?.rows;

describe("an organization's Tenant, removed for good", () => {
  it("stays unless this deletion is over and no repository is left", async () => {
    const { org } = await makeOrg();
    expect(await go(org)).toBe(409);
    await deleted(org, { at: AT, until: Date.now() + 86_400_000 });
    expect(await go(org)).toBe(409);
    await deleted(org, null);
    expect(await go(org)).toBe(409);
    await deleted(org, OVER);
    expect(await go(org, AT + 1)).toBe(409);
    await settle(org);
    // Its owner's home still knows it, for a restore.
    expect(await placeAt(org)).toBe(1);
  });

  it("tells everyone with a place there, and goes once they've heard, with its rows in the directory", async () => {
    const { org } = await makeOrg();
    const other = await makeOrg();
    for (const id of [org, other.org])
      await env.directory.batch([
        env.directory
          .prepare("INSERT OR IGNORE INTO org_owners VALUES (?, ?)")
          .bind(OWNER, id),
        env.directory
          .prepare("INSERT INTO project_numbers (owner_id, last) VALUES (?, 3)")
          .bind(id),
        env.directory
          .prepare("INSERT INTO blocks (owner_id, blocked_id) VALUES (?, 6999)")
          .bind(id),
      ]);
    await settle(org);
    await settle(other.org);
    await deleted(org, OVER);
    const first = await ownRowsOf(tenantOf(org), async () => {
      expect(await go(org)).toBe("going");
    });
    // Asked again before its people have heard, it waits.
    expect(await go(org)).toBe("going");
    await settle(org);
    expect(await placeAt(org)).toBe(0);
    const last = await ownRowsOf(tenantOf(org), async () => {
      expect(await go(org)).toBe("gone");
    });
    for (const used of [first, last]) {
      expect(used.read).toBeLessThanOrEqual(rows?.read ?? 0);
      expect(used.written).toBeLessThanOrEqual(rows?.written ?? 0);
    }
    expect(await directory(org)).toBe(0);
    expect(await go(org)).toBe(404);
    // Another organization of the same person's is as it was.
    expect(await placeAt(other.org)).toBe(1);
    expect(await directory(other.org)).toBeGreaterThanOrEqual(3);
  });
});
