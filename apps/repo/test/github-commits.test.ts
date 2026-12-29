// The commits of a copy's closed pull requests (github-commits-ops.ts, githost#1025), with stand-ins for GitHub, the
// engine and whoever pays: they come after the rest, in a pack no clone is given, and nothing about them stops the copy.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import type { FetchResult, JobRequest } from "@githost/engine/contract";
import { reads } from "@githost/directory/d1";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it, vi } from "vitest";
import type * as GithubCode from "../src/github-import/github-code.ts";
import * as GithubImportActor from "../src/github-import/github-import-actor.ts";
import * as GithubImportOps from "../src/github-import/github-import-ops.ts";
import type * as GithubImport from "../src/github-import/github-import.ts";
import type * as GithubRead from "../src/github-import/github-read.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { actOf } from "./fixtures/acts.ts";
import { TEST_KEYS } from "./keys.ts";
import { itemsOf, rowsIn } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const OWNER = 11;
const oid = (n: number): string => n.toString(16).padStart(40, "0");
const headOf = (n: number): string => oid(100_000 + n);
const mergeOf = (n: number): string => oid(200_000 + n);
const BASE = oid(7);

interface World {
  readonly started: JobRequest[];
  readonly reserved: number[];
  readonly stopped: string[];
  /** How many closed pull requests GitHub has: the odd ones merged. */
  pulls: number;
  left: number | undefined;
  busy: boolean;
  down: boolean;
}

let nextRepo = 12_900;

/** A repository with code of its own, a copy of `pulls` closed pull requests in it, and `fn` once their commits are next. */
async function inCopy(
  pulls: number,
  fn: (context: Repo.Context, world: World) => Promise<void>,
  token?: string,
): Promise<void> {
  nextRepo += 1;
  const repoId = nextRepo;
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "construct", anonymous: true },
        })),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "commits" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  const world: World = {
    started: [],
    reserved: [],
    stopped: [],
    pulls,
    left: undefined,
    busy: false,
    down: false,
  };
  await runInDurableObject(stub, async (instance: RepoDomain) => {
    const own = instance.initContext(reads(env.directory));
    if (own === undefined) throw new Error("not constructed");
    own.sql.exec(
      "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
      BASE,
    );
    const context: Repo.Context = {
      ...own,
      ports: {
        ...own.ports,
        tenant: {
          ...own.ports.tenant,
          reserve: (_tenant, body) => {
            if (world.busy)
              return Promise.reject(
                new HttpError({
                  status: 409,
                  type: "fetching",
                  message: "Three are",
                }),
              );
            world.reserved.push(body.bytes);
            const { left } = world;
            if (left !== undefined && body.bytes > left)
              return Promise.resolve(
                left > 0
                  ? { ok: true, reservationId: "r-less", bytes: left }
                  : { ok: false, reason: "over-limit", message: "No room" },
              );
            return Promise.resolve({
              ok: true,
              reservationId: "r" + String(world.reserved.length),
              bytes: body.bytes,
            });
          },
        },
        engine: {
          ...own.ports.engine,
          startJob(req) {
            world.started.push(req);
            return world.down
              ? Promise.reject(new Error("no Container"))
              : Promise.resolve({ job_id: req.job_id, forgotten: [] });
          },
          lookAtJob(req) {
            if (req.stop === true) world.stopped.push(req.job_id);
            return Promise.resolve({
              running: false,
              ended: false,
              progress: null,
            });
          },
        },
      },
    };
    await GithubImportOps.start(
      context,
      actOf(OWNER),
      { repository: "mona/hello", token },
      githubOf(world),
    );
    for (let n = 0; viewOf(context).list !== "reviews"; n++) {
      if (n > 200) throw new Error("never got to them");
      await step(context, world);
    }
    await fn(context, world);
  });
}

const user = { login: "mona", id: 5, type: "User" };

const pullOf = (n: number): object => ({
  number: n,
  title: "Pull " + String(n),
  body: "",
  state: "closed",
  user,
  labels: [],
  assignees: [],
  milestone: null,
  created_at: "2024-01-01T00:00:00Z",
  updated_at: "2024-01-02T00:00:00Z",
  closed_at: "2024-01-02T00:00:00Z",
  merged_at: n % 2 === 1 ? "2024-01-02T00:00:00Z" : null,
  merge_commit_sha: mergeOf(n),
  draft: false,
  head: {
    ref: "topic-" + String(n),
    sha: headOf(n),
    repo: { full_name: "mona/hello" },
  },
  base: { ref: "main", sha: BASE, repo: { full_name: "mona/hello" } },
});

const githubOf =
  (world: World): GithubRead.Send =>
  (address) => {
    const { pathname, searchParams } = new URL(address);
    if (pathname !== "/repos/mona/hello/pulls")
      return Promise.resolve(Response.json([]));
    const [page, per] = [
      Number(searchParams.get("page") ?? 1),
      Number(searchParams.get("per_page") ?? 100),
    ];
    const all = Array.from({ length: world.pulls }, (_, i) => i + 1);
    const next = new URL(address);
    next.searchParams.set("page", String(page + 1));
    return Promise.resolve(
      Response.json(all.slice((page - 1) * per, page * per).map(pullOf), {
        headers:
          page * per < world.pulls
            ? { link: `<${next.href}>; rel="next"` }
            : {},
      }),
    );
  };

/**
 * The copy's queued steps taken and run, as the queue runs them: one from before it was stopped may be there too, and
 * does nothing. When the last was due, or undefined when there was none.
 */
async function step(
  context: Repo.Context,
  world: World,
): Promise<number | undefined> {
  const rows = context.sql
    .exec<{ payload: string; scheduled: number }>(
      "DELETE FROM actor_queue WHERE type = 'github-import/step' RETURNING payload, scheduled",
    )
    .toArray();
  for (const row of rows)
    await GithubImportOps.step(
      { context, claims: undefined, iss: undefined },
      JSON.parse(row.payload) as GithubCode.StepMessage,
      githubOf(world),
    );
  return rows.at(-1)?.scheduled;
}

async function finish(context: Repo.Context, world: World): Promise<void> {
  for (let n = 0; viewOf(context).state === "running"; n++) {
    if (n > 50) throw new Error("it goes on for good");
    await step(context, world);
  }
}

function jobOf(world: World): {
  readonly id: string;
  readonly job: Extract<JobRequest["job"], { kind: "fetch" }>;
  readonly asked: number[];
} {
  const req = world.started.at(-1);
  if (req?.job.kind !== "fetch") throw new Error("no fetch started");
  return {
    id: req.job_id,
    job: req.job,
    asked: (req.job.pulls ?? []).map((p) => p.number),
  };
}

const brought = (
  whole: number[],
  over: { stored?: boolean; bytes?: number } = {},
): FetchResult => ({
  stored: true,
  objects: 9,
  bytes: 1_000_000,
  duplicates: 0,
  cut: null,
  lfs: null,
  refs: [],
  head: null,
  listed_at: 1234,
  tokens: [],
  whole,
  ...over,
});

const refusedWith = (
  why:
    | "too-large"
    | "too-long"
    | "host"
    | "refused"
    | "not-found"
    | "unauthorized",
): FetchResult => ({
  why,
  error: "Because " + why,
  progress: null,
  tokens: [],
  tokens_more: false,
});

/** The engine's report and the job's swap, as its queue has them. */
async function report(
  context: Repo.Context,
  world: World,
  value: FetchResult,
): Promise<void> {
  const { id } = jobOf(world);
  JobsOps.recordReport(context, id, {
    repo: "r" + String(context.entity.repoId),
    job_id: id,
    kind: "fetch",
    result: { ok: true, kind: "fetch", value },
  });
  await JobsOps.swap(context, { type: "packs/swap", jobId: id });
}

function viewOf(context: Repo.Context): GithubImport.View {
  const view = GithubImportOps.view(context);
  if (view === null) throw new Error("no copy");
  return view;
}

const garbage = (context: Repo.Context): string[] =>
  context.sql
    .exec<{ key: string }>("SELECT key FROM pack_garbage")
    .toArray()
    .map((r) => r.key);

const settled = (context: Repo.Context): unknown[] =>
  context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'packs/settle'",
    )
    .toArray()
    .map((r): unknown =>
      Reflect.get(Object(JSON.parse(r.payload)), "reservationId"),
    );

/** The pull requests that hold their commits here. */
const holding = (context: Repo.Context): number[] =>
  context.sql
    .exec<{ number: number }>(
      "SELECT number FROM pulls WHERE let_go_at IS NULL ORDER BY number",
    )
    .toArray()
    .map((r) => r.number);

describe("the commits of closed pull requests", () => {
  it("come after the rest, in a pack no clone is given, and the copy then ends", async () => {
    await inCopy(3, async (context, world) => {
      expect(viewOf(context)).toMatchObject({ came: { pulls: 3 } });
      expect(viewOf(context).commits).toBeUndefined();
      await step(context, world);
      const { job } = jobOf(world);
      expect(job.pulls).toEqual([
        { number: 1, head: headOf(1), base: BASE, merged: mergeOf(1) },
        { number: 2, head: headOf(2), base: BASE, merged: undefined },
        { number: 3, head: headOf(3), base: BASE, merged: mergeOf(3) },
      ]);
      expect(job.maxBytes).toBe(world.reserved[0]);
      expect(viewOf(context).commits).toMatchObject({ state: "coming" });
      // Nothing more is asked while the engine is at it.
      expect(await step(context, world)).toBeUndefined();

      await report(context, world, brought([1, 3]));
      await step(context, world);
      expect(holding(context)).toEqual([1, 3]);
      expect(PullsSql.letGoWhy(context.sql, 2)).toBe("copied");
      expect(PacksSql.select(context.sql)).toMatchObject([
        { key: job.key, bytes: 1_000_000, hidden: true },
      ]);
      expect(settled(context)).toEqual(["r1"]);
      expect(PacksSql.selectJobRunning(context.sql)).toBe(false);
      await finish(context, world);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        commits: { state: "here", came: 2, left: 1, bytes: 1_000_000 },
        reviewed: 3,
      });
      expect(world.started).toHaveLength(1);
      // Where it is in them is the object's own.
      expect(Object.keys(viewOf(context).commits ?? {}).sort()).toEqual([
        "bytes",
        "came",
        "left",
        "state",
        "why",
      ]);
    });
  });

  it("count as here where nothing had to be stored, and a pack that brings none whole goes", async () => {
    await inCopy(1, async (context, world) => {
      await step(context, world);
      await report(context, world, brought([1], { stored: false, bytes: 0 }));
      await step(context, world);
      expect(holding(context)).toEqual([1]);
      expect(PacksSql.select(context.sql)).toEqual([]);
      expect(viewOf(context).commits).toMatchObject({ came: 1, bytes: 0 });
    });
    await inCopy(1, async (context, world) => {
      await step(context, world);
      await report(context, world, brought([]));
      await step(context, world);
      expect(holding(context)).toEqual([]);
      expect(PacksSql.select(context.sql)).toEqual([]);
      expect(garbage(context)).toContain(jobOf(world).job.key);
      await finish(context, world);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        commits: { state: "missing", came: 0, left: 1, bytes: 0 },
      });
    });
  });

  it("aren't taken from an engine that doesn't know of them, whose pack is of something else", async () => {
    await inCopy(1, async (context, world) => {
      await step(context, world);
      const { whole: _, ...old } = brought([1]) as Extract<
        FetchResult,
        { stored: boolean }
      >;
      await report(context, world, old);
      await step(context, world);
      expect(holding(context)).toEqual([]);
      expect(PacksSql.select(context.sql)).toEqual([]);
      expect(garbage(context)).toContain(jobOf(world).job.key);
      expect(viewOf(context).commits).toMatchObject({ state: "coming" });
    });
  });

  it("leaves out the one that can't be taken, and brings all the others", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await inCopy(12, async (context, world) => {
      const BAD = 5;
      await step(context, world);
      for (let n = 0; viewOf(context).commits?.state === "coming"; n++) {
        if (n > 30) throw new Error("it goes on for good");
        const { asked } = jobOf(world);
        await report(
          context,
          world,
          asked.includes(BAD) ? refusedWith("refused") : brought(asked),
        );
        const before = world.started.length;
        for (
          let k = 0;
          k < 3 &&
          world.started.length === before &&
          viewOf(context).commits?.state === "coming";
          k++
        )
          await step(context, world);
      }
      expect(holding(context)).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]);
      await finish(context, world);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        commits: { state: "here", came: 11, left: 1 },
      });
      // Every fetch's room is let go, once.
      expect(new Set(settled(context)).size).toBe(world.started.length);
    });
  });

  it("stays on GitHub where there's no room, or trouble doesn't end, and the copy still ends well", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await inCopy(3, async (context, world) => {
      world.left = 0;
      await finish(context, world);
      expect(world.started).toEqual([]);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        stopped: null,
        commits: { state: "missing", came: 0, left: 3, why: "no-room" },
        reviewed: 3,
      });
    });
    await inCopy(3, async (context, world) => {
      world.down = true;
      await finish(context, world);
      expect(world.started).toHaveLength(4);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        commits: { state: "missing", left: 3, why: "trouble" },
      });
      expect(settled(context)).toHaveLength(4);
      expect(PacksSql.selectJobRunning(context.sql)).toBe(false);
    });
  });

  it("land five thousand at a time", async () => {
    const MANY = 5000;
    await inCopy(MANY, async (context, world) => {
      await step(context, world);
      const { asked } = jobOf(world);
      expect(asked).toHaveLength(MANY);
      await report(context, world, brought(asked));
      // Measured here at 49 ms, its transaction and all.
      await step(context, world);
      expect(viewOf(context).commits).toMatchObject({ came: MANY });
    });
  }, 120_000);

  it("bring nothing back once somebody has a commit removed here for good", async () => {
    const remove = (context: Repo.Context, state: string): void => {
      context.sql.exec("DELETE FROM commit_removals");
      context.sql.exec(
        "INSERT INTO commit_removals (commit_oid, state, asked_by_id, asked_at) VALUES (?, ?, ?, 1)",
        oid(40),
        state,
        OWNER,
      );
    };
    const LEFT = {
      state: "done",
      stopped: null,
      commits: { state: "missing", came: 0, left: 2, why: "removal" },
    };
    // Before they're asked for.
    await inCopy(2, async (context, world) => {
      remove(context, "gone");
      await finish(context, world);
      expect(world.started).toEqual([]);
      expect(viewOf(context)).toMatchObject(LEFT);
    });
    // Asked for once one that came to nothing is there, and another begins before they land.
    await inCopy(2, async (context, world) => {
      remove(context, "refused");
      await step(context, world);
      const { job } = jobOf(world);
      remove(context, "looking");
      await report(context, world, brought([1, 2]));
      await finish(context, world);
      expect(holding(context)).toEqual([]);
      expect(PacksSql.select(context.sql)).toEqual([]);
      expect(garbage(context)).toContain(job.key);
      expect(settled(context)).toEqual(["r1"]);
      expect(viewOf(context)).toMatchObject(LEFT);
    });
  });

  it("fill only the spare room of whoever pays: what fits comes, and the rest stays on GitHub", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const FITS = 3;
    await inCopy(12, async (context, world) => {
      world.left = 40_000_000;
      await step(context, world);
      for (let n = 0; viewOf(context).commits?.state === "coming"; n++) {
        if (n > 40) throw new Error("it goes on for good");
        const { asked } = jobOf(world);
        const room = FITS - holding(context).length;
        await report(
          context,
          world,
          asked.length > room ? refusedWith("too-large") : brought(asked),
        );
        const before = world.started.length;
        for (
          let k = 0;
          k < 3 &&
          world.started.length === before &&
          viewOf(context).commits?.state === "coming";
          k++
        )
          await step(context, world);
      }
      expect(holding(context)).toEqual([1, 2, 3]);
      // 12, 6, 3, then the next three in halves down to one: it doesn't go on to each of the others.
      expect(world.started).toHaveLength(6);
      await finish(context, world);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        stopped: null,
        commits: { state: "missing", came: 3, left: 9, why: "no-room" },
      });
      expect(new Set(settled(context)).size).toBe(1);
    });
    // Too little to ask GitHub for, and what was held of it is let go.
    await inCopy(2, async (context, world) => {
      world.left = 500_000;
      await finish(context, world);
      expect(world.started).toEqual([]);
      expect(settled(context)).toEqual(["r-less"]);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        commits: { state: "missing", came: 0, left: 2, why: "no-room" },
      });
    });
  });

  it("takes no more than there's room for, and waits its turn without counting a try", async () => {
    await inCopy(1, async (context, world) => {
      world.busy = true;
      for (let n = 0; n < 6; n++) await step(context, world);
      expect(world.started).toEqual([]);
      expect(viewOf(context).commits).toMatchObject({ state: "coming" });
      // Not GitHub's limit, which is what a wait says.
      expect(viewOf(context).waitUntil).toBeNull();
      world.busy = false;
      world.left = 5_000_000;
      await step(context, world);
      expect(jobOf(world).job.maxBytes).toBe(5_000_000);
    });
  });

  it("stopped meanwhile, lets go of what was coming, and goes on from there", async () => {
    await inCopy(2, async (context, world) => {
      await step(context, world);
      const { id, job } = jobOf(world);
      await GithubImportOps.stop(context);
      expect(world.stopped).toEqual([id]);
      expect(garbage(context)).toContain(job.key);
      expect(PacksSql.selectJobRunning(context.sql)).toBe(false);
      expect(viewOf(context).state).toBe("stopped");
      await GithubImportOps.start(
        context,
        actOf(OWNER),
        { repository: "mona/hello", token: undefined },
        githubOf(world),
      );
      await step(context, world);
      expect(jobOf(world).id).not.toBe(id);
      await report(context, world, brought([1, 2]));
      await finish(context, world);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        commits: { state: "here", came: 2, left: 0 },
      });
    });
  });

  it("stops with a token that has ended, and another brings them", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await inCopy(
      2,
      async (context, world) => {
        await step(context, world);
        await report(context, world, refusedWith("unauthorized"));
        await step(context, world);
        expect(viewOf(context)).toMatchObject({
          state: "stopped",
          stopped: "token",
          commits: { state: "coming", came: 0, left: 0 },
        });
        expect(settled(context)).toHaveLength(1);
        await GithubImportOps.start(
          context,
          actOf(OWNER),
          { repository: "mona/hello", token: "github_pat_b" },
          githubOf(world),
        );
        await step(context, world);
        await report(context, world, brought([1, 2]));
        await finish(context, world);
        expect(viewOf(context)).toMatchObject({
          state: "done",
          commits: { state: "here", came: 2, left: 0 },
        });
      },
      "github_pat_a",
    );
    // Asked without one, it's private now: they stay there, and it isn't asked again and again.
    await inCopy(2, async (context, world) => {
      await step(context, world);
      await report(context, world, refusedWith("unauthorized"));
      await finish(context, world);
      expect(world.started).toHaveLength(1);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        commits: { state: "missing", left: 2, why: "trouble" },
      });
    });
  });

  it("is told by the door to go on only while its fetch does", async () => {
    await inCopy(1, async (context, world) => {
      await step(context, world);
      const access = { context, claims: undefined, iss: undefined };
      const { id } = jobOf(world);
      expect(await GithubImportOps.door(access, id)).toMatchObject({
        may: true,
        repository: "mona/hello",
      });
      await report(context, world, brought([1]));
      expect(await GithubImportOps.door(access, id)).toEqual({ may: false });
    });
  });

  it("costs what its message declares, with as many as a fetch takes", async () => {
    const { rows } = GithubImportActor.policies["github-import/step"];
    if (rows?.each === undefined) throw new Error("no rows for each item");
    const { each } = rows;
    const many = 5000;
    await inCopy(1, async (context, world) => {
      const { sql } = context;
      // Beside the one that came, as so many more would be.
      sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, draft, waiting_on, act, let_go_at, let_go_why, commits_kept)
         SELECT i, 't', substr('0000000000000000000000000000000000000000' || printf('%x', 100000 + i), -40), ?, 'main', ?, 0, '{"kind":"nobody","accounts":[]}', 0, 1, 'copied', 1 FROM n`,
        many,
        context.entity.repoId,
        BASE,
      );
      const costs = async (): Promise<void> => {
        let items = 0;
        const cost = await rowsIn(
          sql,
          async () => {
            items = await itemsOf(async () => {
              await step(context, world);
            });
          },
          true,
        );
        expect(items).toBeGreaterThanOrEqual(many);
        expect(items).toBeLessThanOrEqual(each.most);
        const said = JSON.stringify({ ...cost, items });
        expect(cost.read, said).toBeLessThanOrEqual(
          rows.read + items * each.read,
        );
        expect(cost.written, said).toBeLessThanOrEqual(
          rows.written + items * each.written,
        );
      };
      await costs();
      const { asked } = jobOf(world);
      expect(asked).toHaveLength(many);
      await report(context, world, brought(asked));
      await costs();
      expect(holding(context)).toHaveLength(many);
    });
  });
});
