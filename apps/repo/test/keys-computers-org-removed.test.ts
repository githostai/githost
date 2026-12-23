// An organization's saved keys, its secrets and its computers, removed for good with it (githost/githost#862): what
// each object does when the organization's Account tells it to go. The Tenant is real; the engine is a stand-in.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import * as Keys from "../src/keys/keys.ts";
import * as OutboxSql from "../src/runner-queue/outbox/outbox-sql.ts";
import type { RunnerQueueDomain } from "../src/runner-queue/runner-queue-domain.ts";
import { portsFromEnv } from "../src/runner-queue/runner-queue-ports.ts";
import { RUNNER_QUEUE_ROUTES } from "../src/runner-queue/runner-queue-routes.ts";
import * as RunnerSql from "../src/runner-queue/runner-queue-sql.ts";
import {
  AT,
  OWNER,
  auth,
  deleted,
  makeOrg,
  post,
  setUp,
  signedIn,
  tenantOf,
} from "./org-removed-world.ts";
import { ownRowsOf } from "./rows-of.ts";

/** Deleted at AT, and over long since. */
const OVER = { at: AT, until: 2_000 };

beforeAll(setUp);

/** What `stub` answers told to go, its status or its answer. */
async function go(
  stub: DurableObjectStub,
  org: number,
  at = AT,
): Promise<unknown> {
  const { status, body } = await post(
    stub,
    "/org-removed",
    await auth("org-removed"),
    { org, at },
  );
  return status === 200 ? Reflect.get(Object(body), "answer") : status;
}

/** Whether anything is stored there, its alarm too. */
const holds = (stub: DurableObjectStub): Promise<boolean> =>
  runInDurableObject(
    stub,
    async (_o, state) =>
      (await state.storage.getAlarm()) !== null ||
      state.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf%' ESCAPE '\\'",
        )
        .toArray().length > 0,
  );

describe("its keys and secrets", () => {
  const keysOf = (home: Keys.Home) =>
    env.KeysDomain.getByName(Keys.keysName(home));

  async function withKey(): Promise<{
    readonly org: number;
    readonly keys: DurableObjectStub;
  }> {
    const { org } = await makeOrg();
    const { status } = await post(
      tenantOf(org),
      "/account-keys",
      await signedIn(),
      {
        name: "SITE_TOKEN",
        value: "made-up-" + "k".repeat(32),
        where: {
          hosts: ["api.example.com"],
          headers: [{ header: "authorization", how: "bearer" }],
          calls: [{ name: "deploy", method: "PUT", path: "/sites/*" }],
        },
        agents: [],
        repoIds: [],
      },
    );
    expect(status).toBe(201);
    return { org, keys: keysOf({ accountId: org }) };
  }
  const count = (keys: DurableObjectStub): Promise<number> =>
    runInDurableObject(keys, (_o, state) =>
      Number(
        state.storage.sql.exec("SELECT count(*) AS n FROM keys_saved").one()[
          "n"
        ],
      ),
    );

  it("stay unless the organization's own Tenant says that this deletion is over", async () => {
    const { org, keys } = await withKey();
    const stays = async (answer: number): Promise<void> => {
      expect(await go(keys, org)).toBe(answer);
      expect(await count(keys)).toBe(1);
    };
    await stays(409);
    await deleted(org, { at: AT, until: Date.now() + 86_400_000 });
    await stays(409);
    await deleted(org, null);
    await stays(409);
    await deleted(org, OVER);
    expect(await go(keys, org + 1)).toBe(404);
    expect(await count(keys)).toBe(1);
  });

  it("go at once, and the object once its Tenant has the log of it", async () => {
    const { org, keys } = await withKey();
    await deleted(org, OVER);
    expect(await go(keys, org)).toBe("copying");
    expect(await count(keys)).toBe(0);
    for (let i = 0; i < 10; i++)
      if (!(await runDurableObjectAlarm(keys))) break;
    expect(await go(keys, org)).toBe("gone");
    expect(await holds(keys)).toBe(false);
    const log = await runInDurableObject(tenantOf(org), (_o, state) =>
      JSON.stringify(
        state.storage.sql.exec("SELECT * FROM audit_log").toArray(),
      ),
    );
    expect(log).toContain("organization-over");
    // Told again, it makes nothing.
    expect(await go(keys, org)).toBe("gone");
    expect(await holds(keys)).toBe(false);
  });

  it("answer gone where there never were any, and a repository's aren't an organization's", async () => {
    const { org } = await makeOrg();
    await deleted(org, OVER);
    const actions = keysOf({ accountId: org, actions: true });
    expect(await go(actions, org)).toBe("gone");
    expect(await holds(actions)).toBe(false);
    expect(await go(keysOf({ repoId: org }), org)).toBe(404);
  });
});

describe("its computers and its agents' containers", () => {
  let nth = 0;
  /** What the engine was asked, and what it answers. */
  interface Engine {
    readonly asked: string[];
    up: boolean;
  }
  async function queue(
    org: number,
    kind: "local" | "container",
  ): Promise<{
    readonly stub: DurableObjectStub;
    readonly engine: Engine;
  }> {
    const runnerId = "gone" + String(nth++);
    const stub = env.RunnerQueueDomain.getByName("r" + runnerId);
    const engine: Engine = { asked: [], up: true };
    await runInDurableObject(stub, (o: RunnerQueueDomain, state) => {
      const ContainerDomain = {
        getByName: (name: string) => ({
          fetch: (url: string) => {
            engine.asked.push(name + new URL(url).pathname);
            return Promise.resolve(
              Response.json({}, { status: engine.up ? 200 : 503 }),
            );
          },
        }),
      };
      o.ports = portsFromEnv(Object.assign({}, env, { ContainerDomain }));
      o.schema.build();
      RunnerSql.insert(
        state.storage.sql,
        {
          runnerId,
          ownerId: org,
          ownerType: "Organization",
          name: "studio",
          kind,
          capacity: 1,
          agentId: kind === "container" ? 77 : undefined,
        },
        1,
      );
    });
    return { stub, engine };
  }
  const revoke = (stub: DurableObjectStub): Promise<unknown> =>
    runInDurableObject(stub, (_o, state) =>
      RunnerSql.revoke(state.storage.sql, 1),
    );

  it("stay unless the deletion is over, and removed each of them", async () => {
    const { org } = await makeOrg();
    const { stub } = await queue(org, "local");
    expect(await go(stub, org)).toBe(409);
    await deleted(org, OVER);
    expect(await go(stub, org)).toBe(409);
    await revoke(stub);
    expect(await go(stub, org + 1)).toBe("not-its");
    expect(await holds(stub)).toBe(true);
    expect(await go(stub, org)).toBe("gone");
    expect(await holds(stub)).toBe(false);
    expect(await go(stub, org)).toBe(404);
  });

  it("wait until each session's last word is sent", async () => {
    const { org } = await makeOrg();
    const { stub } = await queue(org, "local");
    await deleted(org, OVER);
    await revoke(stub);
    await runInDurableObject(stub, (_o, state) => {
      OutboxSql.insertMove(state.storage.sql, {
        session: "s",
        agentId: OWNER,
        state: "ended",
        why: null,
        cause: null,
        nativeId: null,
        workdir: null,
        kept: null,
        until: null,
        remoteControlUrl: null,
        remoteControlLink: null,
        ran: null,
        asking: null,
        setup: null,
        failedTurn: null,
        incident: null,
        work: null,
        deleted: null,
      });
    });
    expect(await go(stub, org)).toBe("going");
    await runInDurableObject(stub, (_o, state) =>
      state.storage.sql.exec("DELETE FROM outbox"),
    );
    expect(await go(stub, org)).toBe("gone");
  });

  it("go only once the engine has taken an agent's disk, within what's declared", async () => {
    const { org } = await makeOrg();
    const { stub, engine } = await queue(org, "container");
    await deleted(org, OVER);
    engine.up = false;
    expect(await go(stub, org)).toBe("going");
    expect(await holds(stub)).toBe(true);
    engine.up = true;
    const used = await ownRowsOf(stub, async () => {
      expect(await go(stub, org)).toBe("gone");
    });
    expect(engine.asked).toHaveLength(2);
    expect(engine.asked[1]).toMatch(/^gone\d+\/forget$/);
    expect(await holds(stub)).toBe(false);
    const rows = RUNNER_QUEUE_ROUTES.find(
      (r) => r.path === "/org-removed",
    )?.rows;
    expect(used.read).toBeLessThanOrEqual(rows?.read ?? 0);
    expect(used.written).toBeLessThanOrEqual(rows?.written ?? 0);
  });
});
