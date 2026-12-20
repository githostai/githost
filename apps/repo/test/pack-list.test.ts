// The pack list the Repo object keeps in memory (PacksSql.selectPacks): read once, then the same
// frozen list until something writes packs, and never a list a rolled-back write left behind.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as PacksSql from "../src/packs/packs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { listPack } from "./fixtures/packs.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const REPO = 9590;

const stub = (): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName("r" + String(REPO)) as DurableObjectStub<RepoDomain>;

function inRepo<T>(fn: (context: Repo.Context) => T | Promise<T>): Promise<T> {
  return runInDurableObject(stub(), async (instance: RepoDomain) => {
    const context = instance.initContext();
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

const pack = (n: number): string =>
  `r${String(REPO)}/${String(1700000000000 + n)}-p${String(n)}.pack`;

const list = (c: Repo.Context, n: number): void => {
  listPack(
    c.sql,
    {
      key: pack(n),
      objects: 10,
      bytes: 1000,
      duplicates: 0,
      agent: "acme",
      cut: null,
      merged: null,
    },
    Date.now(),
  );
};

const keys = (c: Repo.Context): string[] =>
  PacksSql.select(c.sql).map((p) => p.key);

describe("the pack list an object keeps", () => {
  it("is read once and shared frozen, read again after a write, and forgets a write rolled back", async () => {
    const construct = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "construct", anonymous: true },
    });
    const made = await stub().fetch("https://repo/", {
      method: "POST",
      headers: {
        authorization: "Bearer " + construct,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        repoId: REPO,
        ownerId: 11,
        tenantId: 11,
        name: "pack-list",
        visibility: "public",
      }),
    });
    expect(made.status).toBe(201);
    await inRepo((c) => {
      // The key the list is kept under is the object's one SqlStorage, however it's reached.
      expect(c.state.storage.sql).toBe(c.sql);
      c.storage.transactionSync(() => {
        list(c, 0);
      });
      const first = PacksSql.select(c.sql);
      expect(first.map((p) => p.key)).toEqual([pack(0)]);
      // The same list, and frozen whole: no caller can change what the next one is given.
      expect(PacksSql.select(c.sql)).toBe(first);
      expect(Object.isFrozen(first)).toBe(true);
      expect(first.every((p) => Object.isFrozen(p))).toBe(true);
      // A write reads it again.
      c.storage.transactionSync(() => {
        list(c, 1);
      });
      expect(keys(c)).toEqual([pack(0), pack(1)]);
      PacksSql.deletePack(c.sql, pack(0));
      expect(keys(c)).toEqual([pack(1)]);
      // A transaction that lists a pack, reads the list, and then throws: nothing of it stays.
      expect(() =>
        c.storage.transactionSync(() => {
          list(c, 2);
          expect(keys(c)).toEqual([pack(1), pack(2)]);
          throw new Error("rolled back");
        }),
      ).toThrow("rolled back");
      expect(keys(c)).toEqual([pack(1)]);
    });
    // And a later visit reads what's stored.
    expect(await inRepo((c) => keys(c))).toEqual([pack(1)]);
  });
});
