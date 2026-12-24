// Whose storage a repository counts against when it changes owner, over real objects: a Repo and
// both owners' Tenants, with the ports the Worker gives them (ports.ts), so nothing here says for a
// Tenant what it would have counted.
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Principal } from "@githost/lib/claims";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { beforeEach, describe, expect, it } from "vitest";
import * as Acts from "../src/acts/acts.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import { MIGRATIONS, type RepoDomain } from "../src/repo/repo-domain.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as StoredSql from "../src/stored/stored-sql.ts";
import * as UsageOps from "../src/tenant/usage/usage-ops.ts";
import * as DirectorySql from "../src/tenant/directory/directory-sql.ts";
import {
  MIGRATIONS as TENANT_MIGRATIONS,
  type TenantDomain,
} from "../src/tenant/tenant-domain.ts";
import * as UsageSql from "../src/tenant/usage/usage-sql.ts";
import { addAccount, addRepo, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

let next = 8_400;

const user = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});

const sealOf = (id: number): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: user(id) });

const repoOf = (repoId: number): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;

const tenantOf = (id: number): DurableObjectStub<TenantDomain> =>
  env.TenantDomain.getByName(
    "t" + String(id),
  ) as DurableObjectStub<TenantDomain>;

/** A person with a Tenant of their own, or an organization that `owner` founded. */
async function account(owner: number | null = null): Promise<number> {
  const id = next++;
  await addAccount(env.directory, { id, login: "u" + String(id) });
  const made = await tenantOf(id).fetch("https://tenant/", {
    method: "POST",
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: { kind: "service", purpose: "construct", anonymous: true },
        })),
    },
    body: JSON.stringify({
      tenantId: id,
      kind: owner === null ? "User" : "Organization",
      firstOwner: owner,
    }),
  });
  expect(made.status, await made.text()).toBe(201);
  return id;
}

/** A public repository of `ownerId`'s, constructed and listed. */
async function repository(ownerId: number): Promise<number> {
  const repoId = next++;
  const name = "moves-" + String(repoId);
  await addRepo(env.directory, {
    ownerId,
    owner: "u" + String(ownerId),
    repoId,
    name,
  });
  const made = await repoOf(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "construct", anonymous: true },
        })),
    },
    body: JSON.stringify({
      repoId,
      ownerId,
      tenantId: ownerId,
      name,
      visibility: "public",
    }),
  });
  expect(made.status, await made.text()).toBe(201);
  await runInDurableObject(repoOf(repoId), (_i: RepoDomain, state) => {
    RefsSql.apply(
      state.storage.sql,
      [
        {
          name: "refs/heads/main",
          old: "0".repeat(40),
          new: "a".repeat(40),
          forced: false,
        },
      ],
      { act: Acts.nobody, reason: "push", session: null },
      Date.now(),
      true,
    );
  });
  // Its slot, as RepoService's create reserves and settles it.
  await runInDurableObject(tenantOf(ownerId), (_i: TenantDomain, state) => {
    UsageOps.settle(
      state.storage.sql,
      { repoId, id: "create:" + String(repoId), repos: 1 },
      Date.now(),
    );
  });
  await drain(repoId, ownerId);
  return repoId;
}

/** Run what the repository and its owners have queued, until nothing more is due. */
async function drain(repoId: number, ...tenants: number[]): Promise<void> {
  for (let i = 0; i < 12; i++) {
    // Whatever waits (a stored/settle's hour, a poll) is due now.
    for (const stub of [repoOf(repoId), ...tenants.map(tenantOf)]) {
      await runInDurableObject(stub, async (_i, state) => {
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type IN ('stored/settle', 'repo/transfer', 'packs/settle', 'releases/settle')",
        );
        await state.storage.setAlarm(Date.now());
      });
      await runDurableObjectAlarm(stub);
    }
  }
}

/** Bytes pushed, as a push's transaction counts them. */
async function push(repoId: number, bytes: number): Promise<void> {
  await runInDurableObject(repoOf(repoId), (instance: RepoDomain, state) => {
    state.storage.transactionSync(() => {
      // As its receive does: the pack listed, then its facts told.
      PacksSql.insert(
        state.storage.sql,
        {
          key: `r${String(repoId)}/${String(next++)}.pack`,
          objects: 1,
          bytes,
          agent: "someone",
          cut: null,
          merged: null,
        },
        { kind: "counted", duplicates: 0, against: [] },
        Date.now(),
      );
      const { context } = instance;
      if (context === undefined) throw new Error("not constructed");
      ReplicationOps.recordFacts(context, Date.now());
    });
  });
}

/** A kept version of an issue's text, as an edit's transaction counts it. */
const keep = (repoId: number, bytes: number): Promise<void> =>
  runInDurableObject(repoOf(repoId), (_i: RepoDomain, state) => {
    state.storage.transactionSync(() => {
      state.storage.sql.exec(
        "INSERT INTO issues_versions (thing_id, version, prior, bytes, reason, at, kept_until) VALUES ('issue/1/body', 1, '{}', ?, 'edited', 1, ?)",
        bytes,
        Date.now() + 86_400_000,
      );
      StoredSql.addStoredBytes(state.storage.sql, bytes);
    });
  });

async function call(
  repoId: number,
  who: number,
  method: string,
  path: string,
  body?: unknown,
): Promise<unknown> {
  const res = await repoOf(repoId).fetch("https://repo" + path, {
    method,
    headers: { authorization: "Bearer " + (await sealOf(who)) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  expect(res.status, `${method} ${path}: ${text}`).toBeLessThan(300);
  return text === "" ? null : JSON.parse(text);
}

/** A release of one file, uploaded: its id. */
async function releaseFile(
  repoId: number,
  who: number,
  bytes: number,
): Promise<number> {
  const made = (await call(repoId, who, "POST", "/releases", {
    tag: "v" + String(next++),
    draft: true,
  })) as { readonly releaseId: number };
  const claim = async (sub: { on: string } | { for: number }) =>
    "Bearer " +
    (await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "assets", ...sub },
    }));
  const reserved = await repoOf(repoId).fetch(
    `https://repo/releases/${String(made.releaseId)}/assets/reserve`,
    {
      method: "POST",
      headers: { authorization: await claim({ on: await sealOf(who) }) },
      body: JSON.stringify({
        name: "app.bin",
        contentType: "application/octet-stream",
        bytes,
      }),
    },
  );
  const answer = await reserved.text();
  expect(reserved.status, answer).toBe(201);
  const { asset } = JSON.parse(answer) as {
    readonly asset: { readonly assetId: number };
  };
  const done = await repoOf(repoId).fetch(
    `https://repo/releases/assets/${String(asset.assetId)}/complete`,
    {
      method: "POST",
      headers: { authorization: await claim({ for: who }) },
      body: JSON.stringify({ bytes }),
    },
  );
  expect(done.status, await done.text()).toBe(200);
  return asset.assetId;
}

interface Counted {
  readonly storage: number;
  readonly repos: number;
  /** What this repository holds of it. */
  readonly here: number;
}

const counted = (tenantId: number, repoId: number): Promise<Counted> =>
  runInDurableObject(tenantOf(tenantId), (_i: TenantDomain, state) => {
    const one = (sql: string, ...args: number[]): number =>
      state.storage.sql.exec<{ n: number }>(sql, ...args).toArray()[0]?.n ?? 0;
    return {
      storage: one("SELECT storage_bytes AS n FROM usage"),
      repos: one("SELECT repo_count AS n FROM usage"),
      here: one("SELECT bytes AS n FROM usage_repos WHERE repo_id = ?", repoId),
    };
  });

async function transfer(
  repoId: number,
  from: number,
  to: number,
  organization: number,
  by = from,
): Promise<void> {
  // Known at its new owner's, as the directory tells it: an organization's owner has no role on a
  // repository its Tenant doesn't list, or while it doesn't know itself as an organization. First,
  // since a repository holds a role it was answered.
  await runInDurableObject(tenantOf(to), (_i: TenantDomain, state) => {
    DirectorySql.putAccount(state.storage.sql, {
      accountId: to,
      login: "u" + String(to),
      kind: to === organization ? "Organization" : "User",
      name: "u" + String(to),
      ownerId: null,
    });
    DirectorySql.putRepo(state.storage.sql, {
      repoId,
      name: "moves-" + String(repoId),
      ownerId: to,
      visibility: "public",
      createdAt: 1,
    });
  });
  await call(repoId, by, "POST", "/transfer", {
    from,
    to,
    toTenant: to,
    reason: "user",
  });
}

/** The rule the total keeps after every step: the sum of what the repository's rows say it stores. */
const summed = (repoId: number): Promise<void> =>
  runInDurableObject(repoOf(repoId), (_i: RepoDomain, state) => {
    const { sql } = state.storage;
    const { bytes } = RepoSql.selectStored(sql);
    const git = RepoSql.select(sql)?.gitBytes;
    expect(StoredSql.recount(sql).bytes).toBe(bytes);
    expect(RepoSql.select(sql)?.gitBytes).toBe(git);
  });

beforeEach(() => applyDirectory(env.directory));

describe("whose storage a repository counts against", () => {
  it("all moves to the new owner with a transfer, and comes off there when deleted", async () => {
    const from = await account();
    // People move a repository to an organization they own, or back.
    const to = await account(from);
    const repoId = await repository(from);
    await push(repoId, 1_000);
    await keep(repoId, 20);
    const asset = await releaseFile(repoId, from, 300);
    await drain(repoId, from, to);
    await summed(repoId);
    const before = await counted(from, repoId);
    expect(before.here).toBe(1_320);

    await transfer(repoId, from, to, to);
    await drain(repoId, from, to);
    expect(await counted(from, repoId)).toEqual({
      storage: before.storage - 1_320,
      repos: before.repos - 1,
      here: 0,
    });
    expect(await counted(to, repoId)).toEqual({
      repos: 1,
      storage: 1_320,
      here: 1_320,
    });

    await call(repoId, from, "DELETE", "/releases/assets/" + String(asset));
    await drain(repoId, from, to);
    expect(await counted(to, repoId)).toMatchObject({
      storage: 1_020,
      here: 1_020,
    });
    await summed(repoId);
  });

  it("counts for its owner alone when it's moved away and back before either was told", async () => {
    const from = await account();
    const to = await account(from);
    const repoId = await repository(from);
    await push(repoId, 1_000);
    await drain(repoId, from, to);
    // Neither move's settling has run when the second is made, so the first's is late.
    await transfer(repoId, from, to, to);
    await transfer(repoId, to, from, to, from);
    await drain(repoId, from, to);
    expect(await counted(from, repoId)).toEqual({
      storage: 1_000,
      repos: 1,
      here: 1_000,
    });
    expect(await counted(to, repoId)).toEqual({
      storage: 0,
      repos: 0,
      here: 0,
    });
  });

  it("counts each of an owner's repositories, whose own ids are the same", async () => {
    const owner = await account();
    const [a, b] = [await repository(owner), await repository(owner)];
    for (const repoId of [a, b]) {
      await keep(repoId, 20);
      const asset = await releaseFile(repoId, owner, 300);
      await drain(repoId, owner);
      expect((await counted(owner, repoId)).here).toBe(320);
      await call(repoId, owner, "DELETE", "/releases/assets/" + String(asset));
      await drain(repoId, owner);
      expect((await counted(owner, repoId)).here).toBe(20);
    }
    expect((await counted(owner, a)).storage).toBe(40);
  });

  it("counts the repository's own packs as they're repacked, and never one it borrows", async () => {
    const owner = await account();
    const repoId = await repository(owner);
    await push(repoId, 1_000);
    await push(repoId, 500);
    await runInDurableObject(repoOf(repoId), (_i: RepoDomain, state) => {
      const { sql } = state.storage;
      const stored = (): number => RepoSql.selectStored(sql).bytes;
      const list = (key: string, bytes: number): void => {
        PacksSql.insert(
          sql,
          { key, objects: 1, bytes, agent: "fork", cut: null, merged: null },
          { kind: "counted", duplicates: 0, against: [] },
          Date.now(),
        );
      };
      expect(stored()).toBe(1_500);
      // Another repository's, listed here as a fork lists its parent's: its parent's payer pays.
      list("r1/parent.pack", 9_000);
      list(`r${String(repoId)}1/longer.pack`, 9_000);
      expect(stored()).toBe(1_500);
      // A repack: what it stored, less what it replaced.
      for (const { key } of PacksSql.select(sql))
        if (key.startsWith(`r${String(repoId)}/`))
          PacksSql.deletePack(sql, key);
      list(`r${String(repoId)}/merged.pack`, 1_200);
      expect(stored()).toBe(1_200);
      // A rewrite in place, and a borrowed one rewritten into this repository's own.
      const out = { objects: 1, deduplicated: 0 };
      PacksSql.replaceInPlace(sql, `r${String(repoId)}/merged.pack`, {
        ...out,
        key: `r${String(repoId)}/less.pack`,
        bytes: 700,
      });
      expect(stored()).toBe(700);
      PacksSql.replaceInPlace(sql, "r1/parent.pack", {
        ...out,
        key: `r${String(repoId)}/mine.pack`,
        bytes: 40,
      });
      expect(stored()).toBe(740);
    });
    await summed(repoId);
  });

  it("is summed from what's kept as a repository from before comes up to date, and its payer hears it", async () => {
    const id = next++;
    await runInDurableObject(
      env.RepoDomain.getByName(
        "r" + String(id),
      ) as DurableObjectStub<RepoDomain>,
      (_i: RepoDomain, state) => {
        const { sql } = state.storage;
        const before = MIGRATIONS.filter(
          (m) =>
            !(m.aspect === "repo" && m.version >= 7) &&
            !(m.aspect === "stored" && m.version >= 2),
        );
        applyAspectMigrations(state.storage, before);
        sql.exec(
          "INSERT INTO repo (repo_id, owner_id, tenant_id, name, visibility, default_branch, state, generation, settings, version, created_at, updated_at, pushed_bytes) " +
            "VALUES (?, 11, 11, 'old', 'public', 'main', 'live', 1, '{}', 1, 1, 1, 777)",
          id,
        );
        sql.exec("UPDATE stored SET bytes = 5, unsettled = 5");
        const pack = (key: string, bytes: number, hidden = 0): void => {
          sql.exec(
            "INSERT INTO packs (key, objects, bytes, agent, at, hidden) VALUES (?, 1, ?, 'x', 1, ?)",
            key,
            bytes,
            hidden,
          );
        };
        pack(`r${String(id)}/a.pack`, 1_000);
        pack(`r${String(id)}/hidden.pack`, 200, 1);
        pack("r1/borrowed.pack", 50_000);
        sql.exec(
          "INSERT INTO releases (repo_id, tag, target, draft, prerelease, author_id, created_at) VALUES (?, 'v1', 'main', 0, 0, 1, 1)",
          id,
        );
        sql.exec(
          "INSERT INTO release_assets (repo_id, release_id, name, content_type, bytes, state, uploader_id, created_at, updated_at) VALUES (?, 1, 'a', 'x', 30, 'uploaded', 1, 1, 1)",
          id,
        );
        for (const [state_, bytes] of [
          ["ready", 4],
          ["expired", 40_000],
        ] as const)
          sql.exec(
            "INSERT INTO ci_artifacts (repo_id, run_id, attempt, job_id, name, bytes, state, created_at, updated_at, expires_at) VALUES (?, 1, 1, 1, 'a', ?, ?, 1, 1, 1)",
            id,
            bytes,
            state_,
          );
        for (const [status, size] of [
          ["ready", 3],
          ["deleted", 40_000],
        ] as const)
          sql.exec(
            "INSERT INTO ci_caches (scope, key, version, size, status, created_at, accessed_at) VALUES ('s', ?, 'v', ?, ?, 1, 1)",
            status,
            size,
            status,
          );
        for (const [image, payer, gone] of [
          ["owners", null, null],
          ["others", 12, null],
          ["gone", null, 1],
        ] as const)
          sql.exec(
            "INSERT INTO images (image_id, repo_id, type, bytes, state, uploader_id, created_at, updated_at, payer_id, gone_at) VALUES (?, ?, 'image/png', 2, 'uploaded', 1, 1, 1, ?, ?)",
            image,
            id,
            payer,
            gone,
          );
        sql.exec(
          "INSERT INTO issues_versions (thing_id, version, prior, bytes, reason, at, kept_until) VALUES ('issue/1/body', 1, '{}', 5, 'edited', 1, 2)",
        );
        sql.exec(
          "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled) VALUES ('releases/settle', ?, 0, 1, 0)",
          JSON.stringify({
            type: "releases/settle",
            id: "asset:1",
            reservationId: "r7",
            bytes: 30,
            failures: 0,
          }),
        );

        applyAspectMigrations(state.storage, MIGRATIONS);
        const total = 1_200 + 30 + 4 + 3 + 2 + 5;
        expect(RepoSql.selectStored(sql).bytes).toBe(total);
        expect(RepoSql.selectStored(sql).at).toBeGreaterThan(0);
        expect(StoredSql.recount(sql).bytes).toBe(total);
        expect(
          sql
            .exec<{ type: string }>(
              "SELECT type FROM actor_queue ORDER BY type",
            )
            .toArray()
            .map((r) => r.type),
        ).toEqual(["packs/settle", "stored/settle"]);
        expect(
          sql
            .exec("SELECT 1 FROM sqlite_master WHERE name = 'stored'")
            .toArray(),
        ).toEqual([]);
      },
    );
  });

  it("sums a payer's total from its rows, whether its repositories' totals are told before or after (usage/10)", async () => {
    const settle = async (
      toldFirst: boolean,
    ): Promise<{ storage: number; images: number }> =>
      runInDurableObject(
        env.TenantDomain.getByName(
          "t" + String(next++),
        ) as DurableObjectStub<TenantDomain>,
        (_i: TenantDomain, state) => {
          const { sql } = state.storage;
          applyAspectMigrations(
            state.storage,
            TENANT_MIGRATIONS.filter(
              (m) => !(m.aspect === "usage" && m.version >= 10),
            ),
          );
          // As on githost.ai before: 300 bytes counted for repository 2, whose row is gone.
          sql.exec(
            "INSERT INTO usage_repos (repo_id, bytes, told_at) VALUES (1, 100, 0)",
          );
          sql.exec("INSERT INTO usage_images (repo_id, bytes) VALUES (9, 100)");
          sql.exec(
            "INSERT INTO usage (id, storage_bytes, image_bytes) VALUES (1, 500, 100) " +
              "ON CONFLICT (id) DO UPDATE SET storage_bytes = 500, image_bytes = 100",
          );
          // What a told total does to the payer (UsageOps.told).
          const tell = (repoId: number, bytes: number): void => {
            UsageSql.addTotals(
              sql,
              UsageSql.setRepoBytes(sql, repoId, { bytes, at: 1 }),
              0,
            );
          };
          const told = (): void => {
            tell(2, 300);
            tell(1, 150);
          };
          if (toldFirst) told();
          applyAspectMigrations(state.storage, TENANT_MIGRATIONS);
          if (!toldFirst) told();
          const t = UsageSql.selectTotals(sql);
          return { storage: t.storageBytes, images: t.imageBytes };
        },
      );
    // Both orders end at the rows' sum: 300 and 150 told, and 100 of images.
    expect(await settle(false)).toEqual({ storage: 550, images: 100 });
    expect(await settle(true)).toEqual({ storage: 550, images: 100 });
    // A new payer has no row to sum: the migration writes none.
    const fresh = await runInDurableObject(
      env.TenantDomain.getByName(
        "t" + String(next++),
      ) as DurableObjectStub<TenantDomain>,
      (_i: TenantDomain, state) => {
        applyAspectMigrations(state.storage, TENANT_MIGRATIONS);
        return state.storage.sql.exec("SELECT count(*) AS n FROM usage").one()
          .n;
      },
    );
    expect(fresh).toBe(0);
  });
});
