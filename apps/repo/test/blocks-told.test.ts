// The directory's copy of whom an account blocks (githost/githost#1176), told by its Tenant.
import { env } from "cloudflare:workers";
import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import { reads as directoryReads } from "@githost/directory/d1";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import migration0002 from "../migrations/blocks/0002-blocks-untold.sql";
import * as BlocksSql from "../src/tenant/blocks/blocks-sql.ts";
import * as BlocksTell from "../src/tenant/blocks/blocks-tell.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import type * as Tenant from "../src/tenant/tenant.ts";
import { addAccount } from "./directory.ts";
import {
  AT,
  OWNER,
  deleted,
  makeOrg,
  setUp,
  signedIn,
  tenantOf,
} from "./org-removed-world.ts";
import { TEST_KEYS } from "./keys.ts";
import { ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const [CROW, BEE] = [6901, 6902];

beforeAll(async () => {
  await setUp();
  for (const id of [CROW, BEE])
    await addAccount(env.directory, { id, login: "p" + String(id) });
});

const told = async (owner: number): Promise<unknown[]> =>
  (
    await env.directory
      .prepare(
        "SELECT blocked_id FROM blocks WHERE owner_id = ? ORDER BY blocked_id",
      )
      .bind(owner)
      .all()
  ).results.map((r) => r["blocked_id"]);

async function call(
  method: "PUT" | "DELETE",
  owner: number,
  id: number,
): Promise<number> {
  const res = await tenantOf(owner).fetch(
    "https://do.local/blocks/" + String(id),
    { method, headers: { authorization: "Bearer " + (await signedIn()) } },
  );
  await res.text();
  return res.status;
}
async function settle(owner: number): Promise<void> {
  for (let i = 0; i < 20; i++)
    if (!(await runDurableObjectAlarm(tenantOf(owner)))) return;
}
/** At `owner`'s Tenant. */
const at = <T>(
  owner: number,
  f: (context: Tenant.Context) => T | Promise<T>,
): Promise<T> =>
  runInDurableObject(tenantOf(owner), (instance: TenantDomain) => {
    const context = instance.initContext(directoryReads(env.directory));
    if (context === undefined) throw new Error("no context");
    return f(context);
  });

/** Written behind the routes, in an act as the audit log needs. */
const written = (context: Tenant.Context, write: () => void): void => {
  AuditSql.act(
    context.storage,
    { actor: Audit.NOBODY, now: Date.now() },
    write,
  );
};

describe("whom an account blocks, told to the directory", () => {
  beforeEach(async () => {
    for (const id of [CROW, BEE]) await call("DELETE", OWNER, id);
    await settle(OWNER);
  });

  it("hears of a block and of its end, a person's and an organization's", async () => {
    const { org } = await makeOrg();
    for (const owner of [OWNER, org]) {
      expect(await call("PUT", owner, CROW)).toBe(204);
      expect(await call("PUT", owner, BEE)).toBe(204);
      await settle(owner);
      expect(await told(owner)).toEqual([CROW, BEE]);
      expect(await call("DELETE", owner, CROW)).toBe(204);
      await settle(owner);
      expect(await told(owner)).toEqual([BEE]);
    }
  });

  it("hears that a block ended when an administrator makes them a member", async () => {
    const { org } = await makeOrg();
    await call("PUT", org, CROW);
    await settle(org);
    expect(await told(org)).toEqual([CROW]);
    const admin = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "admin", for: OWNER },
    });
    const res = await tenantOf(org).fetch(
      "https://do.local/reach/by-admin/members/" + String(CROW),
      {
        method: "PUT",
        headers: {
          authorization: "Bearer " + admin,
          "content-type": "application/json",
        },
        body: JSON.stringify({ role: "member" }),
      },
    );
    await res.text();
    expect(res.status).toBe(200);
    await settle(org);
    expect(await told(org)).toEqual([]);
  });

  it("is told again after a write that failed, and of what changed while it was being told", async () => {
    await call("PUT", OWNER, CROW);
    await at(OWNER, async (context) => {
      const down = {
        ...context,
        directory: directoryReads({
          withSession: () => {
            throw new Error("down");
          },
        }),
      };
      await expect(BlocksTell.receive({ context: down })).rejects.toThrow();
      expect(BlocksSql.anyUntold(context.sql)).toBe(true);
      const telling = BlocksTell.receive({ context });
      // Unblocked while the directory is being told of the block.
      written(context, () => BlocksSql.remove(context.sql, CROW));
      await telling;
      expect(BlocksSql.anyUntold(context.sql)).toBe(true);
    });
    expect(await told(OWNER)).toEqual([CROW]);
    await settle(OWNER);
    expect(await told(OWNER)).toEqual([]);
  });

  it("tells the person's Inbox, again where its code didn't know what was asked", async () => {
    await call("PUT", OWNER, CROW);
    const asked: string[] = [];
    let known = false;
    // The Inbox's object, on the code before this route until `known`.
    const inboxes = new Proxy(env.InboxDomain, {
      get: (target, key): unknown =>
        key !== "getByName"
          ? Reflect.get(target, key)
          : (name: string) =>
              new Proxy(target.getByName(name), {
                get: (stub, k): unknown =>
                  k !== "fetch"
                    ? Reflect.get(stub, k)
                    : async (input: RequestInfo, init?: RequestInit) => {
                        const request = new Request(input, init);
                        asked.push(
                          `${request.method} ${name}${new URL(request.url).pathname}`,
                        );
                        return known
                          ? await stub.fetch(request)
                          : Response.json(
                              { type: "not-found", message: "Not Found" },
                              { status: 404 },
                            );
                      },
              }),
    });
    await at(OWNER, async (context) => {
      const seen = {
        ...context,
        env: { ...context.env, InboxDomain: inboxes },
      };
      await expect(BlocksTell.receive({ context: seen })).rejects.toThrow();
      expect(BlocksSql.anyUntold(context.sql)).toBe(true);
      // OWNER has no Inbox: the real object says that nothing waits.
      known = true;
      await BlocksTell.receive({ context: seen });
      expect(BlocksSql.anyUntold(context.sql)).toBe(false);
    });
    const one = "POST i" + String(OWNER) + "/blocked";
    expect(asked).toEqual([one, one]);
  });

  /** Its blocks as they'd be from before the directory kept a copy, its object not started since. */
  async function untold(owner: number): Promise<void> {
    await settle(owner);
    await env.directory.prepare("DELETE FROM blocks").run();
    await at(owner, ({ sql }) => {
      sql.exec(
        "DROP TRIGGER blocks_untold_ai; DROP TRIGGER blocks_untold_ad; DROP TABLE blocks_untold;",
      );
      sql.exec(migration0002);
    });
    await evictDurableObject(tenantOf(owner));
  }

  it("hears of those blocked before it kept a copy, once the object wakes", async () => {
    await call("PUT", OWNER, CROW);
    await untold(OWNER);
    // Somebody asks it something that has nothing to do with telling.
    const asked = await tenantOf(OWNER).fetch("https://do.local/blocks", {
      headers: { authorization: "Bearer " + (await signedIn()) },
    });
    await asked.text();
    expect(asked.status).toBe(200);
    await settle(OWNER);
    expect(await told(OWNER)).toEqual([CROW]);
  });

  it("hears of those a deleted organization blocked before then, once it's restored", async () => {
    const { org } = await makeOrg();
    await call("PUT", org, CROW);
    await deleted(org, { at: AT, until: Date.now() + 86_400_000 });
    await untold(org);
    expect(await told(org)).toEqual([]);
    await deleted(org, null);
    await settle(org);
    expect(await told(org)).toEqual([CROW]);
  });

  it("reads and writes no more than it says, for a page of them", async () => {
    await at(OWNER, (context) => {
      written(context, () => {
        for (let i = 0; i < BlocksTell.PAGE + 5; i++)
          BlocksSql.insert(context.sql, 7000 + i, OWNER, 1);
      });
    });
    const used = await ownRowsOf(tenantOf(OWNER), () =>
      at(OWNER, (context) => BlocksTell.receive({ context })),
    );
    const { rows } = BlocksTell.policies["blocks/tell"];
    const n = BlocksTell.PAGE;
    expect(used.read).toBeLessThanOrEqual(
      (rows?.read ?? 0) + n * (rows?.each?.read ?? 0),
    );
    expect(used.written).toBeLessThanOrEqual(
      (rows?.written ?? 0) + n * (rows?.each?.written ?? 0),
    );
    expect(await told(OWNER)).toHaveLength(n);
    await settle(OWNER);
    expect(await told(OWNER)).toHaveLength(n + 5);
  });
});
