// Removing a commit for good from a repository that never stops being pushed to (packs/swap-hold.ts,
// reclaim-ops.ts, removal-ops.ts). The object runs its own alarms; the test is the engine, answering
// each job a moment after it starts, and the pushers: roots move and packs land before every answer,
// branches are forced and deleted, so each scan finds more to rewrite and each swap a root that moved.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { reads } from "@githost/directory/d1";
import type { JobRequest, PackJobReport } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import * as RemovalOps from "../src/packs/removal-ops.ts";
import * as SwapHold from "../src/packs/swap-hold.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { attest, noEngine, rootsRead } from "./fixtures/engine-fake.ts";
import { listPack } from "./fixtures/packs.ts";
import { moveRef } from "./fixtures/ref-moves.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const ADMIN: Repo.Actor = { accountId: 11, ownerId: null };
const oid = (n: number): string => n.toString(16).padStart(40, "0");
/** The most pushes that land for each job the engine has taken. */
const PUSHES_A_JOB = 6;
/** The most jobs the busy removal may take to end gone. */
const MOST_JOBS = 150;
const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

const stub = (repoId: number): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;

function inRepo<T>(
  repoId: number,
  fn: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(stub(repoId), async (instance: RepoDomain) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });
}

const pack = (repoId: number, n: number): string =>
  `r${String(repoId)}/${String(1700000000000 + n)}-p${String(n)}.pack`;

const list = (c: Repo.Context, key: string): void => {
  listPack(
    c.sql,
    {
      key,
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

async function repository(
  repoId: number,
  started: JobRequest[],
): Promise<void> {
  await runInDurableObject(stub(repoId), (instance: RepoDomain) => {
    instance.ports = {
      ...instance.portsOf(reads(env.directory)),
      engine: {
        ...noEngine,
        async putRoots(_granted, _key, roots) {
          await new Response(roots).text();
        },
        async startJob(req) {
          await attest(req);
          started.push(req);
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
      name: "busy" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  await inRepo(repoId, (c) => {
    c.storage.transactionSync(() => {
      list(c, pack(repoId, 0));
      list(c, pack(repoId, 1));
      moveRef(c.sql, "refs/heads/main", oid(1));
    });
  });
}

describe("removing a commit for good while the repository is pushed to", () => {
  it("finishes, with every write waiting for a swap at most once and none refused", async () => {
    const id = 9420;
    const started: JobRequest[] = [];
    await repository(id, started);
    const secret = oid(9);
    const holder = pack(id, 0);
    /** Packs with something in them nothing reaches, as the engine would find them. */
    const dirty = new Set([holder]);
    const over = new AbortController();
    let moves = 0;
    let longest = 0;
    let mostHeld = 0;
    /** Each job the engine took, by kind. */
    const kinds: string[] = [];

    /** One push: what the door does (RepoDomain.route), then its write. */
    const push = async (): Promise<void> => {
      const n = 1000 + ++moves;
      await inRepo(id, async (c) => {
        const from = Date.now();
        await SwapHold.pass(c.sql);
        longest = Math.max(longest, Date.now() - from);
        c.storage.transactionSync(() => {
          moveRef(c.sql, "refs/heads/main", oid(n));
          const key = pack(id, n);
          if (n % 5 === 0) list(c, key);
          // A force push or a deleted branch: what it left is the next scan's to find.
          if (n % 2 === 0) {
            ReclaimOps.noteHidden(
              c.sql,
              { kept: true, moved: false },
              Date.now(),
            );
            ReclaimOps.noteReclaim(c.sql, Date.now());
          }
          if (n % 10 === 0) dirty.add(key);
        });
      });
    };
    const pushing = (async () => {
      while (!over.signal.aborted) {
        // Two at a time, as many people push, and a few for each job the engine has taken, about as
        // many as land between jobs on an idle machine: on a loaded one the jobs slow down and the
        // pushes would otherwise not, and the removal's clock would then measure the machine.
        if (moves >= PUSHES_A_JOB * (kinds.length + 1)) {
          await sleep(10);
          continue;
        }
        await Promise.all([push(), push()]);
        await sleep(20);
      }
    })();

    // Sealed for each answer: a seal lives a short while, and the run may outlast one.
    const sealed = (): Promise<string> =>
      testSeal({
        iss: "repo",
        key: TEST_KEYS.repoPrivate,
        sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
      });
    const answered = async (
      req: JobRequest,
    ): Promise<PackJobReport["result"]> => {
      const listed = await inRepo(id, (c) =>
        PacksSql.select(c.sql).map((p) => p.key),
      );
      const { job } = req;
      if (job.kind === "reaches") {
        const here = listed.includes(holder);
        return {
          ok: true,
          kind: "reaches",
          value: {
            commit: secret,
            kind: here ? "commit" : null,
            stored: here,
            roots: 1,
            holding: [],
            holding_total: 0,
            broken: [],
            broken_total: 0,
            files_total: 0,
            files_checked: 0,
            files_unread: 0,
            copies_total: 0,
            copies_unread: 0,
            copies: [],
          },
        };
      }
      if (job.kind === "scan")
        return {
          ok: true,
          kind: "scan",
          value: {
            packs: listed.map((key) => ({
              key,
              bytes: 1000,
              live: dirty.has(key) ? 900 : 1000,
              unreachable: dirty.has(key) ? 100 : 0,
              duplicates: 0,
              hidden: 0,
            })),
            reachable: 9,
            missing: 0,
            reach: job.reach,
            reachSha256: "c".repeat(64),
          },
        };
      if (job.kind === "rewrite")
        return {
          ok: true,
          kind: "rewrite",
          value: {
            key: job.key,
            objects: 9,
            bytes: 900,
            deduplicated: 0,
            kept: null,
            extras: [],
          },
        };
      return { ok: false, error: "not this test's" };
    };
    const engine = (async () => {
      for (let at = 0; !over.signal.aborted;) {
        const req = started[at];
        if (req === undefined) {
          await sleep(5);
          continue;
        }
        at++;
        kinds.push(req.job.kind);
        // Long enough for a push to land in, whatever runs.
        await sleep(60);
        const held = await inRepo(id, (c) =>
          SwapHold.until(c.sql, Date.now()) === undefined ? 0 : 1,
        );
        mostHeld += held;
        const res = await stub(id).fetch(
          `https://repo/packs/jobs/${req.job_id}`,
          {
            method: "POST",
            headers: {
              authorization: "Bearer " + (await sealed()),
              "content-type": "application/json",
            },
            body: JSON.stringify({
              repo: "r" + String(id),
              job_id: req.job_id,
              kind: req.job.kind,
              ...rootsRead(req.job_id),
              result: await answered(req),
            }),
          },
        );
        expect(res.status).toBe(200);
      }
    })();

    const removal = await inRepo(
      id,
      (c) => RemovalOps.ask(c, secret, ADMIN, Date.now()).id,
    );
    const stateOf = (): Promise<string | undefined> =>
      inRepo(id, (c) => RemovalOps.state(c.sql, removal)?.state);
    let state = await stateOf();
    // Bounded in the engine's jobs, not in time: on a loaded machine each job takes longer, and the
    // pushes are paced to them (PUSHES_A_JOB), so the jobs a removal needs are what's measured. On
    // an idle machine it needs about 80; the clock is only a backstop.
    const until = Date.now() + 240_000;
    while (Date.now() < until && kinds.length < MOST_JOBS) {
      state = await stateOf();
      if (state === "ready")
        await inRepo(id, (c) => {
          RemovalOps.confirm(c, removal, ADMIN, Date.now());
        });
      else if (
        !["looking", "counting", "confirmed", "clearing", "removing"].includes(
          String(state),
        )
      )
        break;
      await sleep(50);
    }
    over.abort();
    await Promise.all([pushing, engine]);
    const said = await inRepo(id, (c) => RemovalOps.state(c.sql, removal));
    expect(
      said,
      `${String(moves)} pushes; jobs: ${kinds.join(" ")}`,
    ).toMatchObject({ state: "gone", commit: secret });
    expect(mostHeld, "a swap went in under a hold").toBeGreaterThan(0);
    expect(longest, "no push waited past the hold").toBeLessThan(
      SwapHold.HOLD_MS,
    );
    console.info(
      `busy removal: ${String(moves)} pushes, ${String(kinds.length)} jobs, the longest wait ${String(longest)} ms`,
    );
  }, 300_000);
});

/**
 * A rewrite under way whose collect a hold waits for: without one the object's next alarm or request
 * ends the hold (ReclaimOps.held).
 */
const rewriting = (c: Repo.Context, repoId: number): void => {
  const key = pack(repoId, 2);
  PacksSql.setCollect(c.sql, {
    pick: pack(repoId, 0),
    key,
    extras: [],
    older: [],
  });
  PacksSql.insertJob(c.sql, {
    jobId: crypto.randomUUID(),
    kind: "rewrite",
    inputs: [pack(repoId, 0)],
    outputKey: key,
    startedAt: Date.now(),
    deadline: Date.now() + 3_600_000,
    reach: null,
  });
};

describe("a removal's hold", () => {
  it("lets what waited through in the order it came, when it ends, and then rests", async () => {
    const id = 9421;
    await repository(id, []);
    await inRepo(id, async (c) => {
      const went: number[] = [];
      const waiting = (): Promise<unknown> =>
        Promise.all(
          [1, 2, 3].map(async (n) => {
            await SwapHold.pass(c.sql);
            went.push(n);
          }),
        );
      const free = SwapHold.pass(c.sql).then(() => went.push(0));
      await free;
      expect(went, "no hold, no wait").toEqual([0]);
      rewriting(c, id);

      expect(SwapHold.begin(c.sql, Date.now())).toBe(true);
      const ended = waiting();
      await scheduler.wait(50);
      expect(went).toEqual([0]);
      SwapHold.end(c.sql, Date.now());
      await ended;
      expect(went).toEqual([0, 1, 2, 3]);
      expect(
        SwapHold.begin(c.sql, Date.now()),
        "none right after: writes have their turn",
      ).toBe(false);
    });
  });

  it("ends by itself when its time is up, in the same order", async () => {
    const id = 9423;
    await repository(id, []);
    await inRepo(id, async (c) => {
      rewriting(c, id);
      // Begun so long ago that 200 ms are left, and whatever it waited for never comes.
      const from = Date.now();
      expect(SwapHold.begin(c.sql, from - SwapHold.HOLD_MS + 200)).toBe(true);
      const went: number[] = [];
      await Promise.all(
        [1, 2, 3].map(async (n) => {
          await SwapHold.pass(c.sql);
          went.push(n);
        }),
      );
      expect(went).toEqual([1, 2, 3]);
      expect(Date.now() - from).toBeGreaterThanOrEqual(150);
      expect(Date.now() - from).toBeLessThan(5_000);
      expect(
        SwapHold.begin(c.sql, Date.now()),
        "then twice its length free",
      ).toBe(false);
    });
  });

  it("begins none while the news that a repository went private still waits", async () => {
    const begun = async (id: number, waits: boolean): Promise<boolean> => {
      await repository(id, []);
      return inRepo(id, async (c) => {
        // A rewrite whose swap moved roots have refused twice, with someone waiting for it.
        PacksSql.setCollect(c.sql, {
          pick: pack(id, 0),
          key: pack(id, 2),
          extras: [],
          older: [],
          moved: SwapHold.HOLD_AFTER,
        });
        c.storage.transactionSync(() => {
          ReclaimOps.askReclaim(c.sql, Date.now());
          if (waits)
            QueueSql.enqueue(
              c.sql,
              { type: "repo/beacon-purge", since: Date.now(), attempt: 1 },
              {
                priority: Queue.PRIORITY_BACKGROUND,
                scheduled: Date.now() + 60_000,
              },
            );
        });
        await ReclaimOps.reclaim(c);
        return SwapHold.until(c.sql, Date.now()) !== undefined;
      });
    };
    expect(await begun(9424, false), "nothing to tell").toBe(true);
    expect(await begun(9425, true), "a purge to try again").toBe(false);
  });

  it("holds a request that moves a ref, and no other, until it ends", async () => {
    const id = 9422;
    await repository(id, []);
    await inRepo(id, (c) => {
      rewriting(c, id);
      expect(SwapHold.begin(c.sql, Date.now())).toBe(true);
    });
    const token = await testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "pack-jobs", anonymous: true },
    });
    const call = (method: string, path: string): Promise<Response> =>
      stub(id).fetch("https://repo" + path, {
        method,
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        ...(method === "GET" ? {} : { body: "{}" }),
      });
    let moved = false;
    const write = call("POST", "/git/receive/commit").then((r) => {
      moved = true;
      return r;
    });
    await (await call("GET", "/refs/counts")).text();
    await sleep(200);
    expect(moved, "waiting").toBe(false);
    await inRepo(id, (c) => {
      SwapHold.end(c.sql, Date.now());
    });
    await (await write).text();
    expect(moved).toBe(true);
  });
});
