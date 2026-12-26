// The stored aspect: aspects add bytes inside their own transactions, and the payer's Tenant hears
// the total, whole, once for an hour's changes.
import { runInDurableObject } from "cloudflare:test";
import { unusedForks } from "./fixtures/forks-port.ts";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type * as Usage from "../src/tenant/usage/usage.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as StoredSql from "../src/stored/stored-sql.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { NO_JOBS } from "./fixtures/jobs-fake.ts";
import { NO_PLANNER } from "./fixtures/planner-fake.ts";
import { NO_BEACON } from "./fixtures/beacon-fake.ts";
import { NO_CROSS_REFS, NO_PROJECTS } from "./fixtures/cross-refs-fake.ts";
import { NO_WEBHOOKS } from "./fixtures/webhooks-fake.ts";

const OWNER = 11;
let next = 7000;

/** A constructed repository whose Tenant port records settles, failing the first `failures`. */
async function repo(failures = 0): Promise<{
  stub: DurableObjectStub<RepoDomain>;
  settles: Usage.SettleBody[];
}> {
  const repoId = next++;
  const settles: Usage.SettleBody[] = [];
  let left = failures;
  const ports: Repo.Ports = {
    beacon: NO_BEACON,
    crossRefs: NO_CROSS_REFS,
    projectFacts: NO_PROJECTS,
    webhooks: NO_WEBHOOKS,
    forks: unusedForks,
    jobs: NO_JOBS,
    planner: NO_PLANNER,
    tenant: {
      roles: () => Promise.reject(new Error("no roles batch here")),
      role: async () => ({
        role: null,
        inside: false,
        epoch: 1,
        refs: [],
        paths: [],
        countsAs: null,
        named: false,
        blocked: false,
        cappedBy: null,
        version: null,
        ended: false,
        stopped: null,
        teams: [],
        shutOut: false,
        org: false,
      }),
      standing: () => Promise.reject(new Error("no standing reads here")),
      reserve: async () => ({ ok: true, reservationId: "res-1" }),
      countImages: () => Promise.resolve(),
      chargeCi: () => Promise.resolve(),
      addAgentCi: () => Promise.resolve(),
      places: () => Promise.reject(new Error("no places here")),
      admitCi: () => Promise.resolve({ ok: true as const }),
      settle: async (_t, s) => {
        if (left-- > 0) throw new Error("tenant unavailable");
        settles.push(s);
      },
      usage: () =>
        Promise.resolve({
          limits: { unlimited: true as const, plan: "none" },
          usage: {
            storageBytes: 0,
            reservedBytes: 0,
            repoCount: 0,
            ciSeconds: 0,
            period: "",
            engineSeconds: 0,
          },
          warnings: [],
        }),
      teamIds: async () => [],
      startable: async (_home, b) => ({
        states: b.agents.map(() => "could" as const),
      }),
      expandTeams: async () => ({ members: [], next: null }),
      teamMembers: async () => ({ members: [], next: null }),
      approvers: () => Promise.resolve([]),
      owns: async () => false,
      madeBy: () => Promise.resolve(null),
      hasMember: async () => false,
      issueTypes: async () => [],
      deliver: async (_t, b) => ({
        acked: b.events.at(-1)?.seq ?? 0,
        refused: [],
      }),
      removeStatus: () => Promise.resolve(),
      audit: () => Promise.resolve(),
      isPublic: async () => true,
      unlist: async () => {},
    },
    engine: noEngine,
    inbox: {
      deliver: async (_a, b) => ({
        acked: b.events.at(-1)?.seq ?? 0,
        refused: [],
      }),
    },
    directory: {
      kin: () =>
        Promise.resolve({
          ids: new Map(),
          repos: [],
          movedFrom: [],
          parentOwners: [],
        }),
      claimWiki: () => Promise.reject(new Error("unused")),
      settle: () => Promise.reject(new Error("unused")),
      wikiOf: async () => null,
      markDeleted: async () => {},
      restore: async () => {},
      release: async () => {},
      placeholders: () => Promise.resolve(new Map()),
      codeOwners: async () => ({ owner: null, ids: new Map() }),
      authors: async () => new Map(),
      logins: async () => new Map(),
      move: async () => "moved" as const,
      whoAct: () => Promise.resolve(new Set()),
      peopleOf: () => Promise.resolve([]),
      siteAdmins: () => Promise.resolve({ owner: null, ids: [] }),
      askHearers: () =>
        Promise.resolve({ owner: null, saver: null, people: [] }),
      takenNames: async () => new Set<string>(),
      ids: async () => new Map<string, number>(),
      rename: () => Promise.resolve("renamed" as const),
    },
  };
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  await runInDurableObject(stub, (instance: RepoDomain) => {
    instance.ports = ports;
  });
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + seal,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "web",
      visibility: "private",
    }),
  });
  expect(made.status).toBe(201);
  return { stub, settles };
}

/** Run `f` in the object, then everything due on its queue. */
async function thenDrain(
  stub: DurableObjectStub<RepoDomain>,
  f: (state: DurableObjectState) => void,
): Promise<void> {
  await runInDurableObject(
    stub,
    async (instance: RepoDomain, state: DurableObjectState) => {
      f(state);
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL",
      );
      await instance.alarm();
    },
  );
}

const queued = (state: DurableObjectState): number =>
  state.storage.sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM actor_queue WHERE type = 'stored/settle'",
    )
    .one().n;

const told = (settles: readonly Usage.SettleBody[]) =>
  settles.map((s) => s.stored?.bytes);

describe("stored bytes", () => {
  it("coalesces writes into one settle, and queues one message for them", async () => {
    const { stub, settles } = await repo();
    await thenDrain(stub, (state) => {
      state.storage.transactionSync(() => {
        StoredSql.addStoredBytes(state.storage.sql, 300);
      });
      state.storage.transactionSync(() => {
        StoredSql.addStoredBytes(state.storage.sql, -100);
        StoredSql.addStoredBytes(state.storage.sql, 50);
      });
      expect(queued(state)).toBe(1);
    });
    expect(told(settles)).toEqual([250]);
    // The next change tells the total again, whole.
    await thenDrain(stub, (state) => {
      expect(queued(state)).toBe(0);
      state.storage.transactionSync(() => {
        StoredSql.addStoredBytes(state.storage.sql, 7);
      });
    });
    expect(told(settles)).toEqual([250, 257]);
    const [first, second] = settles.map((s) => s.stored?.at ?? 0);
    expect(second).toBeGreaterThan(first ?? 0);
  });

  it("tells the total as it is by then after a failure", async () => {
    const { stub, settles } = await repo(1);
    await thenDrain(stub, (state) => {
      state.storage.transactionSync(() => {
        StoredSql.addStoredBytes(state.storage.sql, 40);
      });
    });
    expect(settles).toEqual([]);
    await thenDrain(stub, (state) => {
      state.storage.transactionSync(() => {
        StoredSql.addStoredBytes(state.storage.sql, 2);
      });
    });
    expect(told(settles)).toEqual([42]);
  });

  it("waits an hour for more to tell with it, and tells a large growth or anything freed now", async () => {
    const { stub } = await repo();
    const inMs = await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const add = (bytes: number): number => {
          state.storage.transactionSync(() => {
            StoredSql.addStoredBytes(state.storage.sql, bytes);
          });
          expect(queued(state)).toBe(1);
          return (
            state.storage.sql
              .exec<{ scheduled: number }>(
                "SELECT scheduled FROM actor_queue WHERE type = 'stored/settle'",
              )
              .one().scheduled - Date.now()
          );
        };
        return {
          first: add(300),
          more: add(300),
          freed: add(-300),
          large: add(StoredSql.SETTLE_NOW_BYTES),
        };
      },
    );
    expect(inMs.first).toBeGreaterThan(StoredSql.SETTLE_WAIT_MS - 60_000);
    expect(inMs.more).toBeGreaterThan(StoredSql.SETTLE_WAIT_MS - 60_000);
    // Whoever deleted something waits for the room it frees, so even a small one is told now.
    expect(inMs.freed).toBeLessThanOrEqual(0);
    expect(inMs.large).toBeLessThanOrEqual(0);
  });

  it("tells the payer now when a pack goes, as a repack's or a reclaim's does", async () => {
    const { stub } = await repo();
    const out = await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        const id = sql
          .exec<{ id: number }>("SELECT repo_id AS id FROM repo")
          .one().id;
        const key = `r${String(id)}/old.pack`;
        state.storage.transactionSync(() => {
          PacksSql.insert(
            sql,
            {
              key,
              objects: 1,
              bytes: 300,
              agent: "octo",
              cut: null,
              merged: null,
              stray: [],
              hidden: false,
            },
            PacksSql.UNCOUNTED,
            0,
          );
        });
        sql.exec("DELETE FROM actor_queue WHERE type = 'stored/settle'");
        const before = RepoSql.selectStored(sql).bytes;
        state.storage.transactionSync(() => {
          PacksSql.deletePack(sql, key);
        });
        return {
          freed: before - RepoSql.selectStored(sql).bytes,
          inMs: sql
            .exec<{ scheduled: number }>(
              "SELECT scheduled FROM actor_queue WHERE type = 'stored/settle'",
            )
            .toArray()
            .map((r) => r.scheduled - Date.now()),
        };
      },
    );
    expect(out.freed).toBe(300);
    expect(out.inMs).toHaveLength(1);
    expect(out.inMs[0]).toBeLessThanOrEqual(0);
  });

  it("tells a payer nothing once the repository's purge began, which drops all it counted", async () => {
    const { stub, settles } = await repo();
    await runInDurableObject(
      stub,
      async (instance: RepoDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        state.storage.transactionSync(() => {
          StoredSql.addStoredBytes(sql, 300);
        });
        // Its queue as the purge leaves it: only the settle that was waiting.
        sql.exec(
          "INSERT INTO repo_deletion (repo_id, started_at, restorable_until, by_id, last_seq, marked, drained, uncounted, purged_at) " +
            "VALUES (?, 1, 2, NULL, 0, 1, 1, 1, ?)",
          sql.exec<{ id: number }>("SELECT repo_id AS id FROM repo").one().id,
          Date.now(),
        );
        sql.exec("DELETE FROM actor_queue WHERE type != 'stored/settle'");
        sql.exec("UPDATE actor_queue SET scheduled = 0");
        await instance.alarm();
        expect(queued(state)).toBe(0);
      },
    );
    expect(settles).toEqual([]);
  });

  it("rolls the count back with its transaction", async () => {
    const { stub } = await repo();
    await runInDurableObject(
      stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        expect(() =>
          state.storage.transactionSync(() => {
            StoredSql.addStoredBytes(state.storage.sql, 99);
            throw new Error("the write failed");
          }),
        ).toThrow("the write failed");
        expect(RepoSql.selectStored(state.storage.sql).bytes).toBe(0);
        expect(queued(state)).toBe(0);
      },
    );
  });
});
