// The connectivity check in the Workers runtime (packs/check-ops.ts): an administrator's POST
// /packs/check records it as the repository's one pack job, packs/check stores its roots and starts
// it on a fake engine with the repository's counts, and its report, swapped, is what GET
// /packs/check/:id answers. Both routes take api's `check` seal only.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type { JobRequest, PackJobReport } from "@githost/engine/contract";
import * as CheckOps from "../src/packs/check-ops.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as PacksActor from "../src/packs/packs-actor.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { listPack } from "./fixtures/packs.ts";
import { moveRef } from "./fixtures/ref-moves.ts";
import { noEngine, attest, rootsRead } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { itemsOf, rowsIn, type RowsUsed } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

async function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

const oid = (n: number): string => n.toString(16).padStart(40, "0");

/** Each roots object the fake engine stored, by key. */
const stored = new Map<string, string[]>();

/** A constructed repository with `n` packs and a branch; its engine's starts recorded. */
async function repository(
  repoId: number,
  n: number,
  started: JobRequest[],
  engine: { down: boolean } = { down: false },
): Promise<string[]> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(reads(env.directory)),
      engine: {
        ...noEngine,
        async putRoots(_granted, key, roots, bytes) {
          const text = await new Response(roots).text();
          expect(text.length).toBe(bytes);
          stored.set(key, text === "" ? [] : text.trimEnd().split("\n"));
        },
        async startJob(req) {
          started.push(req);
          await attest(req);
          if (engine.down) throw new Error("engine unreachable");
          return { job_id: req.job_id, forgotten: [] };
        },
      },
    };
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub(repoId).fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization: "Bearer " + construct,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: 11,
      tenantId: 11,
      name: "check" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  const keys = Array.from(
    { length: n },
    (_, i) =>
      `r${String(repoId)}/${String(1700000000000 + i)}-p${String(i)}.pack`,
  );
  await inRepo(repoId, (context) => {
    context.storage.transactionSync(() => {
      for (const key of keys)
        listPack(
          context.sql,
          {
            key,
            objects: 10,
            bytes: 1000,
            duplicates: 0,
            agent: "acme",
            cut: null,
            merged: null,
          },
          1,
        );
      if (n > 0)
        context.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
          oid(1),
        );
    });
  });
  return keys;
}

/** A call on /packs/check[/:id] under api's seal for `purpose`. */
async function check(
  repoId: number,
  method: string,
  id?: string,
  purpose = "check",
): Promise<Response> {
  const token = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });
  return stub(repoId).fetch(
    "https://repo/packs/check" + (id === undefined ? "" : "/" + id),
    { method, headers: { authorization: "Bearer " + token } },
  );
}

async function report(
  repoId: number,
  jobId: string,
  result: PackJobReport["result"],
): Promise<Response> {
  const token = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
  });
  const body: PackJobReport = {
    repo: "r" + String(repoId),
    job_id: jobId,
    kind: "check",
    ...rootsRead(jobId),
    result,
  };
  return stub(repoId).fetch(`https://repo/packs/jobs/${jobId}`, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

/** Run the queued packs/check for `id`. */
async function start(repoId: number, id: string): Promise<void> {
  await inRepo(repoId, (c) =>
    CheckOps.start(c, { type: "packs/check", jobId: id }),
  );
}

describe("the connectivity check (POST /packs/check, GET /packs/check/:id)", () => {
  it("starts one job with the repository's roots and counts, and answers its report once swapped", async () => {
    const started: JobRequest[] = [];
    const keys = await repository(9301, 2, started);

    expect((await check(9301, "POST", undefined, "reclaim-state")).status).toBe(
      403,
    );
    expect((await check(9301, "GET")).status).toBe(405);
    const asked = await check(9301, "POST");
    expect(asked.status).toBe(202);
    const { id } = await asked.json<{ id: string; running: true }>();
    expect(typeof id).toBe("string");

    // One pack job at a time: a second ask waits for this one.
    expect((await check(9301, "POST")).status).toBe(409);

    await start(9301, id);
    const req = started[0];
    if (req?.job.kind !== "check") throw new Error("no check started");
    expect(req.job_id).toBe(id);
    expect(req.scope.keys).toEqual(keys);
    // The counts that pick an engine class able to hold the repository.
    expect([req.objects, req.bytes]).toEqual([20, 2000]);
    expect(stored.get(req.job.roots.key)).toEqual([oid(1)]);
    // The roots a clone may reach, and the packs it isn't given: what the check tells set apart by.
    expect([req.job.visible, req.job.hidden]).toEqual([1, []]);

    const running = await check(9301, "GET", id);
    expect(running.status).toBe(202);
    expect(await running.json()).toEqual({ id, running: true });

    const value = {
      objects: 7,
      roots: 1,
      missing_total: 1,
      complete: true,
      missing: [{ id: oid(9), root: oid(1), is_root: false }],
      set_apart_total: 1,
      set_apart: [{ id: oid(8), root: oid(1), is_root: false }],
      names: { dot_git: 0, linked_gitmodules: 0, too_long: 0, other: 0 },
    };
    expect(
      (await report(9301, id, { ok: true, kind: "check", value })).status,
    ).toBe(200);
    await inRepo(9301, async (c) => {
      await JobsOps.swap(c, { type: "packs/swap", jobId: id });
      expect(PacksSql.selectJob(c.sql, id)?.state).toBe("swapped");
      // A check writes nothing: no pack listed or made garbage but its roots object.
      expect(PacksSql.select(c.sql).map((p) => p.key)).toEqual(keys);
    });
    const done = await check(9301, "GET", id);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ id, ...value });

    expect((await check(9301, "GET", "nope")).status).toBe(404);
    // The slot is free again.
    expect((await check(9301, "POST")).status).toBe(202);
  });

  it("answers an engine's failure, and a start that failed, as the check's error", async () => {
    const started: JobRequest[] = [];
    const engine = { down: true };
    await repository(9302, 1, started, engine);
    const { id } = await (await check(9302, "POST")).json<{ id: string }>();
    await start(9302, id);
    const failed = await check(9302, "GET", id);
    expect(failed.status).toBe(200);
    expect(await failed.json()).toEqual({
      id,
      error: "not started: engine unreachable",
    });

    engine.down = false;
    const again = await (await check(9302, "POST")).json<{ id: string }>();
    await start(9302, again.id);
    await report(9302, again.id, { ok: false, error: "walk: object store" });
    await inRepo(9302, async (c) => {
      await JobsOps.swap(c, { type: "packs/swap", jobId: again.id });
      // A check's refusal isn't reclaim's: nothing is marked to retry.
      expect(PacksSql.selectWork(c.sql, "reclaim")).toBeUndefined();
    });
    expect(await (await check(9302, "GET", again.id)).json()).toEqual({
      id: again.id,
      error: "engine: walk: object store",
    });
  });

  it("checks a deleted repository that can still be restored, and starts nothing else there", async () => {
    const started: JobRequest[] = [];
    await repository(9304, 1, started);
    const owner = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "user",
        id: 11,
        login: "acme",
        owner: null,
        chain: [],
        token: null,
        credential: { kind: "signed-in" },
        session: null,
        grantVersion: null,
      },
    });
    const gone = await stub(9304).fetch("https://repo/", {
      method: "DELETE",
      headers: { authorization: "Bearer " + owner },
    });
    expect(gone.status, await gone.text()).toBe(204);
    const asked = await check(9304, "POST");
    expect(asked.status).toBe(202);
    const { id } = await asked.json<{ id: string }>();
    await start(9304, id);
    expect(started.map((s) => s.job.kind)).toEqual(["check"]);
    const value = {
      objects: 1,
      roots: 1,
      missing_total: 0,
      complete: true,
      missing: [],
      set_apart_total: 0,
      set_apart: [],
      names: { dot_git: 0, linked_gitmodules: 0, too_long: 0, other: 0 },
    };
    expect(
      (await report(9304, id, { ok: true, kind: "check", value })).status,
    ).toBe(200);
    await inRepo(9304, (c) =>
      JobsOps.swap(c, { type: "packs/swap", jobId: id }),
    );
    expect(await (await check(9304, "GET", id)).json()).toEqual({
      id,
      ...value,
    });
    // What it stores can be read, and reclaim's next step can't be asked for.
    const reclaim = async (method: string, purpose: string) => {
      const token = await testSeal({
        iss: "api",
        key: TEST_KEYS.apiPrivate,
        sub: { kind: "service", purpose, anonymous: true },
      });
      return (
        await stub(9304).fetch("https://repo/packs/reclaim", {
          method,
          headers: { authorization: "Bearer " + token },
        })
      ).status;
    };
    expect(await reclaim("GET", "reclaim-state")).toBe(200);
    expect(await reclaim("POST", "reclaim-due")).toBe(404);
    // Being deleted for good, nothing of it is there to check.
    const purged = await stub(9304).fetch("https://repo/purge", {
      method: "POST",
      headers: { authorization: "Bearer " + owner },
    });
    expect(purged.status, await purged.text()).toBe(202);
    expect((await check(9304, "POST")).status).toBe(404);
  });

  it("has nothing to check in a repository that stores nothing", async () => {
    await repository(9303, 0, []);
    const r = await check(9303, "POST");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ id: null, empty: true });
  });

  it("stays within its rows a step, and a check whose roots are stored reads the same beside 1 branch and 5,000", async () => {
    const rows = PacksActor.policies["packs/check"].rows;
    if (rows?.each === undefined) throw new Error("no rows for each root");
    const { each } = rows;
    const stored: RowsUsed[] = [];
    for (const [repoId, refs] of [
      [9311, 1],
      [9312, 5_000],
    ] as const) {
      const started: JobRequest[] = [];
      await repository(repoId, 3, started);
      await inRepo(repoId, async (c) => {
        // Recorded here and not by the route, and each step's next one taken off the queue, so no
        // alarm runs the check beside the step measured.
        c.sql.exec("DELETE FROM actor_queue");
        const measure = async (what: string): Promise<RowsUsed[]> => {
          const jobId = crypto.randomUUID();
          PacksSql.insertJob(c.sql, {
            jobId,
            kind: "check",
            inputs: [],
            outputKey: null,
            startedAt: Date.now(),
            deadline: Date.now() + 3_600_000,
            reach: null,
          });
          const steps: RowsUsed[] = [];
          for (const before = started.length; started.length === before;) {
            expect(steps.length, what).toBeLessThan(10);
            let items = 0;
            const used = await rowsIn(
              c.sql,
              async () => {
                items = await itemsOf(() =>
                  CheckOps.start(c, { type: "packs/check", jobId }),
                );
              },
              true,
            );
            expect(used.read, what).toBeLessThanOrEqual(
              rows.read + each.read * items,
            );
            expect(used.written, what).toBeLessThanOrEqual(
              rows.written + each.written * items,
            );
            steps.push(used);
            c.sql.exec("DELETE FROM actor_queue");
          }
          PacksSql.endJob(c.sql, jobId, "refused", "measured");
          return steps;
        };
        c.storage.transactionSync(() => {
          for (let i = 2; i <= refs; i++)
            moveRef(c.sql, "refs/heads/b" + String(i), oid(i));
        });
        await measure("the first");
        const [again, ...more] = await measure("one with its roots stored");
        expect(more).toEqual([]);
        if (again !== undefined) stored.push(again);
        c.storage.transactionSync(() => {
          for (let i = 2; i <= refs; i++)
            moveRef(c.sql, "refs/heads/b" + String(i), oid(100_000 + i));
        });
        await measure("one after every branch moved");
      });
    }
    expect(stored[1]).toEqual(stored[0]);
  });
});
