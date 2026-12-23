// Which repositories keep keys of their own, on the Keys page of whoever has them (githost/githost#902): each one's keys
// object says how many it has, their Tenant keeps a row, and the list reads the rows. Every key here is made up.
import { env } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import * as AuditSql from "@githost/lib/audit-sql";
import { applyAspectMigrations } from "@githost/lib/migrate";
import * as KeysCount from "../src/keys/keys-count.ts";
import * as KeysSql from "../src/keys/keys-sql.ts";
import * as AccountKeys from "../src/tenant/account-keys/account-keys.ts";
import * as ReachSql from "../src/tenant/reach/reach-sql.ts";
import * as TenantClient from "../src/tenant/tenant-client.ts";
import {
  asPerson,
  call,
  keysOf,
  makeRepo,
  ok,
  ORG,
  OWNER,
  person,
  save,
  sealOf,
  sendKeys,
  settleRepo,
  setUp,
  tenantOf,
  transfer,
} from "./keys-world.ts";

beforeAll(setUp);

const keeping = async (account = OWNER): Promise<AccountKeys.Keeping> =>
  (
    await ok(
      call<AccountKeys.Answer>(
        tenantOf(account),
        await sealOf(person(OWNER)),
        "GET",
        "/account-keys",
      ),
    )
  ).keeping;

/** How many keys `account`'s page says `repoId` has; undefined when it doesn't name it. */
const saidOf = async (
  repoId: number,
  account = OWNER,
): Promise<number | undefined> =>
  (await keeping(account)).repositories.find((r) => r.repoId === repoId)?.keys;

const inKeys = <T>(
  repoId: number,
  f: (state: DurableObjectState) => T | Promise<T>,
): Promise<T> =>
  runInDurableObject(keysOf(repoId), (_: unknown, state: DurableObjectState) =>
    f(state),
  );

const stillToSay = (repoId: number) =>
  inKeys(repoId, ({ storage }) => KeysSql.selectCountOut(storage.sql));

/** The rows a Tenant keeps, listed or not. */
const rowOf = (repoId: number, account = OWNER): Promise<number | undefined> =>
  runInDurableObject(
    tenantOf(account),
    (_: unknown, { storage }: DurableObjectState) =>
      storage.sql
        .exec<{ readonly keys: number }>(
          "SELECT keys FROM repo_keys WHERE repo_id = ?",
          repoId,
        )
        .toArray()[0]?.keys,
  );

describe("the repositories that keep keys of their own", () => {
  it("are named with how many each has, as keys are saved and removed", async () => {
    const repoId = await makeRepo();
    const first = await save(repoId);
    await sendKeys(repoId);
    expect(await saidOf(repoId)).toBe(1);
    const second = await save(repoId, { name: "SECOND" });
    await sendKeys(repoId);
    expect(await saidOf(repoId)).toBe(2);
    for (const { number } of [first, second])
      await ok(asPerson(repoId, "DELETE", "/keys/" + String(number)));
    await sendKeys(repoId);
    expect(await saidOf(repoId)).toBeUndefined();
    expect(await rowOf(repoId)).toBeUndefined();
    expect(await stillToSay(repoId)).toBeUndefined();
  });

  it("leave out one that's deleted until it's restored, and lose it for good once it's purged", async () => {
    const repoId = await makeRepo();
    await save(repoId);
    await sendKeys(repoId);
    const { name } = (
      await ok(asPerson<{ repo: { name: string } }>(repoId, "GET", "/"))
    ).repo;
    await ok(asPerson(repoId, "DELETE", "/"));
    await settleRepo(repoId);
    expect(await saidOf(repoId)).toBeUndefined();
    await ok(asPerson(repoId, "POST", "/restore"));
    await settleRepo(repoId);
    expect(await saidOf(repoId)).toBe(1);
    await ok(asPerson(repoId, "DELETE", "/"));
    await settleRepo(repoId);
    await ok(asPerson(repoId, "POST", "/purge", { name }));
    await settleRepo(repoId);
    await sendKeys(repoId);
    await settleRepo(repoId);
    expect(await rowOf(repoId)).toBeUndefined();
  });

  it("lose one that moves to somebody else, and a word that landed late isn't believed once it's back", async () => {
    const repoId = await makeRepo();
    await save(repoId);
    await sendKeys(repoId);
    await transfer(repoId, OWNER, ORG);
    await sendKeys(repoId);
    expect(await rowOf(repoId)).toBeUndefined();
    expect(await saidOf(repoId, ORG)).toBeUndefined();
    // Sent before the move, and arrived after it.
    await runInDurableObject(
      tenantOf(OWNER),
      (_: unknown, { storage }: DurableObjectState) =>
        ReachSql.putRepoKeys(storage.sql, { repoId, keys: 1 }),
    );
    expect(await saidOf(repoId)).toBeUndefined();
    await transfer(repoId, ORG, OWNER, OWNER);
    await sendKeys(repoId);
    expect(await saidOf(repoId)).toBeUndefined();
    expect(await rowOf(repoId)).toBeUndefined();
  });
});

describe("a repository's word of its keys", () => {
  it("is said again when a key was saved while the last one was on its way", async () => {
    const repoId = await makeRepo();
    await save(repoId);
    const sent = await stillToSay(repoId);
    expect(sent).toMatchObject({ keys: 1, tenantId: OWNER });
    await save(repoId, { name: "MEANWHILE" });
    await inKeys(repoId, ({ storage }) =>
      KeysSql.ackCountOut(storage.sql, sent?.marks ?? 0),
    );
    expect(await stillToSay(repoId)).toMatchObject({ keys: 2 });
    await sendKeys(repoId);
    expect(await saidOf(repoId)).toBe(2);
  });

  it("writes nothing in an object that was purged while it was on its way", async () => {
    for (const answers of [true, false]) {
      const repoId = await makeRepo();
      await save(repoId);
      const { promise: purged, resolve: purge } = Promise.withResolvers<void>();
      const { promise: asked, resolve: ask } = Promise.withResolvers<void>();
      const slow = vi
        .spyOn(TenantClient, "countRepoKeys")
        .mockImplementation(async () => {
          ask();
          await purged;
          if (!answers) throw new Error("nobody answered");
        });
      onTestFinished(() => slow.mockRestore());
      const left = await inKeys(repoId, async ({ storage }) => {
        let there = true;
        const sending = KeysCount.sendCount(env, storage, repoId, () => there);
        await asked;
        await storage.deleteAlarm();
        await storage.deleteAll();
        there = false;
        purge();
        await sending;
        return {
          failed: storage.kv.get("count-failed"),
          alarm: await storage.getAlarm(),
          tables: storage.sql
            .exec("SELECT name FROM sqlite_master WHERE name LIKE 'keys_%'")
            .toArray(),
        };
      });
      expect(left).toEqual({ failed: undefined, alarm: null, tables: [] });
      slow.mockRestore();
    }
  });

  it("isn't taken as heard when nobody is there: it's tried again, for about a day", async () => {
    const repoId = await makeRepo();
    await save(repoId);
    await sendKeys(repoId);
    const tell = (failed?: number) =>
      inKeys(repoId, async ({ storage }) => {
        storage.sql.exec("UPDATE keys_home SET tenant_id = 999999");
        KeysSql.markCount(storage.sql);
        if (failed !== undefined) storage.kv.put("count-failed", failed);
        await storage.setAlarm(Date.now());
      });
    const failed = () =>
      inKeys(repoId, ({ storage }) => storage.kv.get<number>("count-failed"));
    await tell();
    const started = Date.now();
    await runDurableObjectAlarm(keysOf(repoId));
    expect(await failed()).toBe(1);
    expect(await stillToSay(repoId)).toMatchObject({ keys: 1 });
    expect(
      await inKeys(repoId, ({ storage }) => storage.getAlarm()),
    ).toBeGreaterThanOrEqual(started + 2_000);
    await tell(33);
    await runDurableObjectAlarm(keysOf(repoId));
    expect(await failed()).toBe(34);
    expect(await stillToSay(repoId)).toBeDefined();
    await tell();
    await runDurableObjectAlarm(keysOf(repoId));
    expect(await failed()).toBeUndefined();
    expect(await stillToSay(repoId)).toBeUndefined();
  });
});

describe("keys/22, on an object built before it", () => {
  const marked = (scope: string, keys: number) =>
    runInDurableObject(
      env.KeysDomain.getByName("keys-22-" + scope + String(keys)) as never,
      (_: unknown, { storage }: DurableObjectState) => {
        const { sql } = storage;
        applyAspectMigrations(storage, [
          ...AuditSql.migrations,
          ...KeysSql.migrations.filter((m) => m.version < 22),
        ]);
        const put = (number: number) =>
          sql.exec(
            "INSERT INTO keys_saved (number, name, about, box, place, version, saved_by, saved_at, " +
              "changed_by, changed_at) VALUES (?, ?, '', 'box', '{}', 1, 1, 1, 1, 1)",
            number,
            "K_" + String(number),
          );
        for (let i = 1; i <= keys; i++) put(i);
        // Its owner, once the keys are there: with one, each write needs an act for the log.
        KeysSql.putOwner(sql, { tenantId: OWNER, generation: 0 }, scope);
        applyAspectMigrations(storage, [
          ...AuditSql.migrations,
          ...KeysSql.migrations,
        ]);
        return KeysSql.selectCountOut(sql)?.keys;
      },
    );

  it("has a repository's keys said, and nothing for one with none or for an account's own", async () => {
    expect(await marked("r12", 2)).toBe(2);
    expect(await marked("r12", 0)).toBeUndefined();
    expect(await marked("a5", 2)).toBeUndefined();
  });
});

describe("a home with very many of them", () => {
  it("names the first by name, counts the rest, and says when it stopped counting", async () => {
    const { MAX_KEEPING, MAX_KEEPING_READ } = AccountKeys;
    const fill = (from: number, to: number) =>
      runInDurableObject(
        tenantOf(ORG),
        (_: unknown, { storage }: DurableObjectState) => {
          for (let i = from; i < to; i++) {
            // Named against their order by id.
            storage.sql.exec(
              "INSERT INTO repos (repo_id, name, owner_id, visibility) VALUES (?, ?, ?, 'private')",
              800_000 + i,
              "zz-" + String(99_999 - i),
              ORG,
            );
            ReachSql.putRepoKeys(storage.sql, { repoId: 800_000 + i, keys: 1 });
          }
        },
      );
    await fill(0, MAX_KEEPING + 7);
    const some = await keeping(ORG);
    expect(some.repositories).toHaveLength(MAX_KEEPING);
    expect(some.more).toBe(7);
    expect(some.repositories[0]?.repoId).toBe(800_000 + MAX_KEEPING + 6);
    await fill(MAX_KEEPING + 7, MAX_KEEPING_READ);
    expect((await keeping(ORG)).more).toBeNull();
  });
});
