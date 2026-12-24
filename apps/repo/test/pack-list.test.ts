// The pack list the Repo object keeps in memory (PacksSql.selectPacks): read once, then the same
// frozen list until something writes packs, and never a list a rolled-back write left behind. Each
// way packs is written, leaves the next read a list read afresh.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as PacksSql from "../src/packs/packs-sql.ts";
import { type RepoDomain } from "../src/repo/repo-domain.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as StoredSql from "../src/stored/stored-sql.ts";
import { listPack, writePacksByHand } from "./fixtures/packs.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const REPO = 9590;
const EVERY_WAY = 9591;
const SIZED = 9592;

const stub = (repo = REPO): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName("r" + String(repo)) as DurableObjectStub<RepoDomain>;

function inRepo<T>(
  fn: (context: Repo.Context) => T | Promise<T>,
  repo = REPO,
): Promise<T> {
  return runInDurableObject(stub(repo), async (instance: RepoDomain) => {
    const context = instance.initContext(reads(env.directory));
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

async function construct(repo: number): Promise<void> {
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repo).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId: repo,
      ownerId: 11,
      tenantId: 11,
      name: "pack-list-" + String(repo),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
}

/** Whether `write` leaves the next read a list read afresh, not the one kept before it. */
function forgets(c: Repo.Context, write: () => void): boolean {
  const before = PacksSql.select(c.sql);
  write();
  return PacksSql.select(c.sql) !== before;
}

describe("the pack list an object keeps", () => {
  it("is read once and shared frozen, read again after a write, and forgets a write rolled back", async () => {
    await construct(REPO);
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
      // A Proxy around the SqlStorage, as a row counter makes, keeps no list of its own: a write
      // through either is read through the other.
      const wrapped = new Proxy(c.sql, {
        get(target, key, receiver) {
          const value: unknown = Reflect.get(target, key, receiver);
          return typeof value === "function"
            ? (...args: unknown[]): unknown =>
                Reflect.apply(value, target, args)
            : value;
        },
      });
      expect(PacksSql.select(wrapped)).toBe(PacksSql.select(c.sql));
      list({ ...c, sql: wrapped }, 3);
      expect(keys(c)).toEqual([pack(1), pack(3)]);
      PacksSql.deletePack(c.sql, pack(3));
      expect(PacksSql.select(wrapped).map((p) => p.key)).toEqual([pack(1)]);
    });
    // And a later visit reads what's stored.
    expect(await inRepo((c) => keys(c))).toEqual([pack(1)]);
  });

  it("is read afresh after each way packs is written", async () => {
    await construct(EVERY_WAY);
    await inRepo((c) => {
      const tip = "a".repeat(40);
      const by = "b".repeat(40);
      expect(forgets(c, () => list(c, 0))).toBe(true);
      expect(forgets(c, () => list(c, 1))).toBe(true);
      expect(forgets(c, () => PacksSql.markUnknown(c.sql, "all"))).toBe(true);
      // A stray tip reached by a ref, and one named by an object read: each clears or names it.
      writePacksByHand(
        c.sql,
        "UPDATE packs SET stray = ? WHERE key = ?",
        tip,
        pack(0),
      );
      expect(forgets(c, () => PacksSql.reachStray(c.sql, [tip]))).toBe(true);
      writePacksByHand(
        c.sql,
        "UPDATE packs SET stray = ? WHERE key = ?",
        tip,
        pack(0),
      );
      expect(forgets(c, () => PacksSql.nameStray(c.sql, [tip], by))).toBe(true);
      // A scan's counts, and a rewrite's output put in its input's place.
      expect(
        forgets(c, () =>
          PacksSql.replaceLive(
            c.sql,
            [
              {
                key: pack(1),
                bytes: 1000,
                live: 10,
                unreachable: 0,
                duplicates: 3,
              },
            ],
            Date.now(),
          ),
        ),
      ).toBe(true);
      expect(
        PacksSql.select(c.sql).find((p) => p.key === pack(1))?.duplicates,
      ).toBe(3);
      expect(
        forgets(c, () =>
          PacksSql.replaceInPlace(c.sql, pack(1), {
            key: pack(2),
            objects: 9,
            bytes: 900,
            deduplicated: 0,
          }),
        ),
      ).toBe(true);
      expect(keys(c)).toEqual([pack(0), pack(2)]);
      expect(forgets(c, () => PacksSql.deletePack(c.sql, pack(0)))).toBe(true);
      expect(keys(c)).toEqual([pack(2)]);
    }, EVERY_WAY);
  });
});

describe("a repository's size (githost#44)", () => {
  it("leaves out a hidden pack until a rewrite brings it out, while its owner pays for both", async () => {
    await construct(SIZED);
    await inRepo((c) => {
      const at = (n: number): string => `r${String(SIZED)}/${String(n)}.pack`;
      const sizes = () => ({
        shown: RepoSql.select(c.sql)?.gitBytes,
        paid: RepoSql.selectStored(c.sql).bytes,
      });
      const add = (n: number, bytes: number, hidden: boolean): void => {
        listPack(
          c.sql,
          {
            key: at(n),
            objects: 10,
            bytes,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
            hidden,
          },
          Date.now(),
        );
      };
      // Nothing a reader may see: it reads as empty, as git says.
      add(1, 1000, true);
      expect(sizes()).toEqual({ shown: 0, paid: 1000 });
      add(2, 200, false);
      add(3, 30, true);
      expect(sizes()).toEqual({ shown: 200, paid: 1230 });
      PacksSql.replaceInPlace(c.sql, at(1), {
        key: at(4),
        objects: 9,
        bytes: 900,
        deduplicated: 0,
      });
      expect(sizes()).toEqual({ shown: 1100, paid: 1130 });
      // The sum says the same, and dropping a hidden one leaves the size as it was.
      StoredSql.recount(c.sql);
      expect(sizes()).toEqual({ shown: 1100, paid: 1130 });
      PacksSql.deletePack(c.sql, at(3));
      expect(sizes()).toEqual({ shown: 1100, paid: 1100 });
    }, SIZED);
  });
});
