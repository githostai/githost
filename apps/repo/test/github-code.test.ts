// The code of a project brought from GitHub (github-code-ops.ts, githost#1180), with stand-ins for GitHub, the engine
// and whoever pays: it lands whole or not at all, a copy that stopped begins it again, and the engine's door is told yes
// only while its fetch goes on.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import type {
  FetchProgress,
  FetchResult,
  JobLookRequest,
  JobRequest,
} from "@githost/engine/contract";
import { reads } from "@githost/directory/d1";
import { HttpError } from "@githost/lib/http-error";
import { openBox } from "@githost/lib/sealed-box";
import { describe, expect, it, vi } from "vitest";
import * as EventsSql from "../src/events/events-sql.ts";
import type * as GithubCode from "../src/github-import/github-code.ts";
import * as GithubImportOps from "../src/github-import/github-import-ops.ts";
import type * as GithubImport from "../src/github-import/github-import.ts";
import type * as GithubRead from "../src/github-import/github-read.ts";
import * as JobsOps from "../src/packs/jobs-ops.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import { canStill } from "../src/repo/can.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { actOf } from "./fixtures/acts.ts";
import { engineHooks } from "./fixtures/engine-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OWNER = 11;
const TOKEN = "github_pat_made-up-0123456789";
const oid = (n: number): string => n.toString(16).padStart(40, "0");

/** What stands in for everything outside the repository's object. */
interface World {
  readonly started: JobRequest[];
  readonly looked: JobLookRequest[];
  readonly reserved: { bytes: number; along?: number | undefined }[];
  /** GitHub's word for the project's size, in KB; and a status of its own in place of the project. */
  kilobytes: number;
  status: number;
  /** What whoever pays has left; undefined: no limit. */
  left: number | undefined;
  /** As many projects as may be are on their way to them. */
  busy: boolean;
  /** The engine refuses to start. */
  down: boolean;
  progress: FetchProgress | null;
  /** The engine is done with the fetch, and hasn't reported it. */
  ended: boolean;
}

let nextRepo = 9_900;

async function inNew(
  fn: (context: Repo.Context, world: World) => Promise<void>,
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
      name: "brought" + String(repoId),
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  const world: World = {
    started: [],
    looked: [],
    reserved: [],
    kilobytes: 2048,
    status: 200,
    left: undefined,
    busy: false,
    down: false,
    progress: null,
    ended: false,
  };
  await runInDurableObject(stub, async (instance: RepoDomain) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("not constructed");
    await fn(
      {
        ...context,
        ports: {
          ...context.ports,
          tenant: {
            ...context.ports.tenant,
            reserve: (_tenant, body) => {
              if (body.fetching === true && world.busy)
                return Promise.reject(
                  new HttpError({
                    status: 409,
                    type: "fetching",
                    message: "Three are",
                  }),
                );
              world.reserved.push({ bytes: body.bytes, along: body.along });
              const { left } = world;
              if (left !== undefined && body.bytes > left)
                return Promise.resolve(
                  body.guess === true && left > 0
                    ? { ok: true, reservationId: "r1", bytes: left }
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
            // Its answer to `push-hooks` where nothing in what's brought is judged, and to nothing else.
            ...engineHooks([]),
            startJob(req) {
              world.started.push(req);
              return world.down
                ? Promise.reject(new Error("no Container"))
                : Promise.resolve({ job_id: req.job_id, forgotten: [] });
            },
            lookAtJob(req) {
              world.looked.push(req);
              return Promise.resolve({
                running: world.progress !== null,
                progress: world.progress,
                ended: world.ended,
              });
            },
          },
        },
      },
      world,
    );
  });
}

/** GitHub: the project itself, and nothing in any of its lists; `issues` off where `closed`. */
const githubOf =
  (world: World, closed = false): GithubRead.Send =>
  (address) => {
    const { pathname, hostname } = new URL(address);
    if (hostname === "github.com")
      return Promise.resolve(new Response(null, { status: 401 }));
    if (pathname === "/repos/mona/hello")
      return Promise.resolve(
        world.status === 200
          ? Response.json({
              full_name: "mona/hello",
              private: false,
              size: world.kilobytes,
            })
          : new Response(null, { status: world.status }),
      );
    if (closed && /\/(issues|milestones)$/.test(pathname))
      return Promise.resolve(new Response(null, { status: 410 }));
    return Promise.resolve(Response.json([]));
  };

const start = (
  context: Repo.Context,
  world: World,
  token?: string,
  closed = false,
): Promise<GithubImport.View> =>
  GithubImportOps.start(
    context,
    actOf(OWNER),
    { repository: "mona/hello", token },
    githubOf(world, closed),
  );

const bare = (context: Repo.Context): Repo.ContextAccess => ({
  context,
  claims: undefined,
  iss: undefined,
});

/** The copy's queued step taken and run; when it was due, or undefined when there was none. */
async function step(
  context: Repo.Context,
  world: World,
  closed = false,
): Promise<number | undefined> {
  const rows = context.sql
    .exec<{ payload: string; scheduled: number }>(
      "DELETE FROM actor_queue WHERE type = 'github-import/step' RETURNING payload, scheduled",
    )
    .toArray();
  // One a stopped copy left behind does nothing, and the copy itself has one at a time.
  const runs = rows.map((r) => ({
    message: JSON.parse(r.payload) as GithubCode.StepMessage,
    scheduled: r.scheduled,
  }));
  expect(new Set(runs.map((r) => r.message.run)).size).toBe(runs.length);
  for (const { message } of runs)
    await GithubImportOps.step(bare(context), message, githubOf(world, closed));
  return runs.at(-1)?.scheduled;
}

function jobOf(world: World): {
  readonly id: string;
  readonly job: Extract<JobRequest["job"], { kind: "fetch" }>;
} {
  const req = world.started.at(-1);
  if (req?.job.kind !== "fetch") throw new Error("no fetch started");
  return { id: req.job_id, job: req.job };
}

const BROUGHT = {
  stored: true,
  objects: 9,
  bytes: 1_000_000,
  duplicates: 0,
  cut: null,
  lfs: { files: 2, bytes: 5000, named: [] },
  refs: [
    {
      ref: "refs/heads/trunk",
      oid: oid(1),
      kind: "commit",
      peeled: null,
      workflows: true,
    },
    { ref: "refs/heads/topic", oid: oid(2), kind: "commit", peeled: null },
    { ref: "refs/tags/v1", oid: oid(3), kind: "tag", peeled: oid(1) },
  ],
  head: "refs/heads/trunk",
  listed_at: 1234,
  tokens: [],
} satisfies FetchResult;

const PROGRESS: FetchProgress = {
  step: "fetching",
  of: 100,
  arrived: 40,
  resolved: 0,
  bytes: 777,
  heard_at: 99,
};

/** The engine's report and the job's swap, as its queue has them; `error`: the engine's own trouble. */
async function report(
  context: Repo.Context,
  world: World,
  value: FetchResult | { readonly error: string },
): Promise<void> {
  const { id } = jobOf(world);
  JobsOps.recordReport(context, id, {
    repo: "r" + String(context.entity.repoId),
    job_id: id,
    kind: "fetch",
    result:
      "error" in value && !("why" in value)
        ? { ok: false, error: value.error }
        : { ok: true, kind: "fetch", value },
  });
  await JobsOps.swap(context, { type: "packs/swap", jobId: id });
}

const refusedWith = (
  why:
    | "too-large"
    | "too-many-refs"
    | "too-long"
    | "host"
    | "refused"
    | "moved"
    | "not-found"
    | "unauthorized",
  over: object = {},
): FetchResult => ({
  why,
  error: "Because " + why,
  progress: PROGRESS,
  tokens: [],
  tokens_more: false,
  ...over,
});

function viewOf(context: Repo.Context): GithubImport.View {
  const view = GithubImportOps.view(context);
  if (view === null) throw new Error("no copy");
  return view;
}

const refs = (context: Repo.Context): string[] =>
  context.sql
    .exec<{ name: string }>("SELECT name FROM refs ORDER BY name")
    .toArray()
    .map((r) => r.name);

const garbage = (context: Repo.Context): string[] =>
  context.sql
    .exec<{ key: string }>("SELECT key FROM pack_garbage")
    .toArray()
    .map((r) => r.key);

/** The reservations queued to be let go. */
const settled = (context: Repo.Context): unknown[] =>
  context.sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'packs/settle'",
    )
    .toArray()
    .map((r): unknown =>
      Reflect.get(Object(JSON.parse(r.payload)), "reservationId"),
    );

/** Nothing of a fetch is left but its pack, to be deleted. */
function expectNothingLeft(context: Repo.Context, world: World): void {
  expect(refs(context)).toEqual([]);
  expect(PacksSql.select(context.sql)).toEqual([]);
  expect(PacksSql.selectJobRunning(context.sql)).toBe(false);
  expect(garbage(context)).toContain(jobOf(world).job.key);
  expect(settled(context)).toContain("r1");
}

describe("a project's code from GitHub", () => {
  it("lands whole: every branch and tag where GitHub had it, one pack, one quiet push, and then the rest of the copy", async () => {
    await inNew(async (context, world) => {
      const begun = await start(context, world);
      expect(begun.code).toMatchObject({ state: "coming", step: "asking" });
      await step(context, world);
      const { job } = jobOf(world);
      expect(job).toMatchObject({
        repository: "mona/hello",
        repoId: context.entity.repoId,
        coming: 2048 * 1024,
        maxBytes: 15e9,
      });
      expect(refs(context)).toEqual([]);
      await report(context, world, BROUGHT);
      // Not before its step.
      expect(refs(context)).toEqual([]);
      await step(context, world);
      expect(refs(context)).toEqual([
        "refs/heads/topic",
        "refs/heads/trunk",
        "refs/tags/v1",
      ]);
      expect(RefsSql.select(context.sql, "refs/tags/v1")).toMatchObject({
        oid: oid(3),
        peeled: oid(1),
      });
      expect(context.entity.defaultBranch).toBe("trunk");
      expect(PacksSql.select(context.sql).map((p) => p.key)).toEqual([job.key]);
      expect(garbage(context)).toEqual([]);
      expect(settled(context)).toEqual(["r1"]);
      expect(viewOf(context)).toMatchObject({
        state: "running",
        code: {
          state: "here",
          bytes: 1_000_000,
          here: {
            listedAt: 1234,
            branches: 2,
            tags: 1,
            largeFiles: { count: 2, bytes: 5000 },
            workflows: true,
          },
        },
      });
      const pushed = EventsSql.selectAfter(context.sql, 0, 100).filter(
        (e) => e.type === "refs.pushed",
      );
      // Nobody here made them, and the log says so.
      expect(
        context.sql.exec("SELECT DISTINCT reason FROM ref_log").toArray(),
      ).toEqual([{ reason: "github" }]);
      expect(
        context.sql.exec("SELECT pushed_at FROM repo").one()["pushed_at"],
      ).toEqual(expect.any(Number));
      expect(pushed).toHaveLength(1);
      expect(pushed[0]?.payload).toMatchObject({
        ref: "refs/heads/trunk",
        workflowsSkipped: true,
      });
      while ((await step(context, world)) !== undefined);
      expect(viewOf(context).state).toBe("done");
      expect(world.started).toHaveLength(1);
    });
  });

  it("brings a project that has nothing yet", async () => {
    await inNew(async (context, world) => {
      await start(context, world);
      await step(context, world);
      await report(context, world, {
        ...BROUGHT,
        stored: false,
        objects: 0,
        bytes: 0,
        lfs: null,
        refs: [],
        head: null,
      });
      await step(context, world);
      expect(viewOf(context).code).toMatchObject({
        state: "here",
        here: { branches: 0, tags: 0 },
      });
      expect(PacksSql.select(context.sql)).toEqual([]);
    });
  });

  it("comes from a project whose issues are off there, with the rest of what it has", async () => {
    await inNew(async (context, world) => {
      await start(context, world, undefined, true);
      await step(context, world, true);
      await report(context, world, BROUGHT);
      while ((await step(context, world, true)) !== undefined);
      expect(viewOf(context)).toMatchObject({
        state: "done",
        code: { state: "here" },
      });
    });
  });

  it("says why it stopped, leaves nothing, and begins again when asked", async () => {
    for (const [result, stopped, code] of [
      [refusedWith("too-large"), "code-too-large", { bytes: 777 }],
      [refusedWith("too-long"), "too-long", {}],
      [refusedWith("moved"), "unreadable", {}],
      [
        refusedWith("too-many-refs", { refs_count: 6000 }),
        "too-many-refs",
        { refs: 6000 },
      ],
      [
        refusedWith("refused"),
        "code-refused",
        { refused: "Because refused", objects: { arrived: 40, of: 100 } },
      ],
    ] as const)
      await inNew(async (context, world) => {
        await start(context, world, TOKEN);
        await step(context, world);
        await report(context, world, result);
        await step(context, world);
        expect(viewOf(context)).toMatchObject({
          state: "stopped",
          stopped,
          code: { state: "missing", ...code },
        });
        expectNothingLeft(context, world);
        expect(
          context.sql.exec("SELECT token, fetch FROM github_import").one(),
        ).toEqual({ token: null, fetch: null });
        expect(await step(context, world)).toBeUndefined();

        const again = await start(context, world);
        expect(again).toMatchObject({
          state: "running",
          code: { state: "coming", bytes: 0 },
        });
        expect(again.code?.refused).toBeUndefined();
        await step(context, world);
        await report(context, world, BROUGHT);
        await step(context, world);
        expect(viewOf(context).code?.state).toBe("here");
        expect(PacksSql.select(context.sql).map((p) => p.key)).toEqual([
          jobOf(world).job.key,
        ]);
      });
  });

  it("says that the token ended, and not that the project is gone, where git is refused one", async () => {
    for (const [token, why, stopped] of [
      [TOKEN, "unauthorized", "token"],
      [TOKEN, "not-found", "not-found"],
      [undefined, "unauthorized", "not-found"],
    ] as const)
      await inNew(async (context, world) => {
        await start(context, world, token);
        await step(context, world);
        await report(context, world, refusedWith(why));
        await step(context, world);
        expect(viewOf(context)).toMatchObject({
          state: "stopped",
          stopped,
          code: { state: "missing" },
        });
        expectNothingLeft(context, world);
      });
  });

  it("stops when somebody asks: the engine is told, and what it brings later is let go", async () => {
    await inNew(async (context, world) => {
      await start(context, world);
      await step(context, world);
      const { id } = jobOf(world);
      await GithubImportOps.stop(context);
      expect(world.looked).toMatchObject([{ job_id: id, stop: true }]);
      expect(viewOf(context)).toMatchObject({
        stopped: "asked",
        code: { state: "missing" },
      });
      expectNothingLeft(context, world);
      await report(context, world, BROUGHT);
      expect(await step(context, world)).toBeUndefined();
      expectNothingLeft(context, world);
    });
    // Between the pack's arrival and its landing.
    await inNew(async (context, world) => {
      await start(context, world);
      await step(context, world);
      await report(context, world, BROUGHT);
      await GithubImportOps.stop(context);
      await step(context, world);
      expectNothingLeft(context, world);
    });
  });

  it("tries again through trouble, each time from nothing, and says so when it doesn't end", async () => {
    await inNew(async (context, world) => {
      await start(context, world);
      await step(context, world);
      // Whether it's private is kept from the first look, for a copy that ends before any of its lists.
      expect(
        context.sql.exec("SELECT there_private FROM github_import").one(),
      ).toEqual({ there_private: 0 });
      const keys: string[] = [];
      for (const trouble of [
        refusedWith("host"),
        { error: "the engine was replaced" },
        refusedWith("host"),
      ]) {
        keys.push(jobOf(world).job.key);
        await report(context, world, trouble);
        const now = Date.now();
        await step(context, world);
        expect(viewOf(context)).toMatchObject({
          state: "running",
          code: { state: "coming" },
        });
        const due = await step(context, world);
        expect(due).toBeGreaterThan(now + 60_000);
      }
      keys.push(jobOf(world).job.key);
      expect(new Set(keys).size).toBe(4);
      await report(context, world, refusedWith("host"));
      await step(context, world);
      expect(viewOf(context)).toMatchObject({
        state: "stopped",
        stopped: "trouble",
      });
      expect(garbage(context).toSorted()).toEqual(keys.toSorted());
    });
  });

  it("is over at its deadline when the engine never says, and begins again", async () => {
    await inNew(async (context, world) => {
      await start(context, world);
      await step(context, world);
      const { id } = jobOf(world);
      context.sql.exec("UPDATE pack_jobs SET deadline = 1");
      await JobsOps.swap(context, { type: "packs/swap", jobId: id });
      await step(context, world);
      expect(world.looked).toMatchObject([{ job_id: id, stop: true }]);
      await step(context, world);
      expect(world.started).toHaveLength(2);
      expect(jobOf(world).id).not.toBe(id);
    });
  });

  it("isn't fetched when it's too large, there's no room, or GitHub doesn't show it", async () => {
    for (const [set, stopped] of [
      [{ kilobytes: 16e6 }, "code-too-large"],
      [{ left: 0 }, "no-room"],
      [{ status: 404 }, "not-found"],
    ] as const)
      await inNew(async (context, world) => {
        await start(context, world);
        Object.assign(world, set);
        await step(context, world);
        expect(viewOf(context)).toMatchObject({
          state: "stopped",
          stopped,
          code: { state: "missing" },
        });
        expect(world.started).toEqual([]);
        expect(PacksSql.selectJobRunning(context.sql)).toBe(false);
      });
  });

  it("stops at the room there's left, and holds more where it came to more than GitHub said", async () => {
    await inNew(async (context, world) => {
      world.left = 500_000;
      await start(context, world);
      await step(context, world);
      expect(jobOf(world).job.maxBytes).toBe(500_000);
      await report(context, world, refusedWith("too-large"));
      await step(context, world);
      expect(viewOf(context).stopped).toBe("no-room");
    });
    await inNew(async (context, world) => {
      world.kilobytes = 100;
      await start(context, world);
      await step(context, world);
      await report(context, world, BROUGHT);
      await step(context, world);
      expect(world.reserved).toEqual([
        { bytes: 102_400, along: undefined },
        { bytes: 1_000_000 - 102_400, along: 102_400 },
      ]);
      expect(viewOf(context).code?.state).toBe("here");
      expect(new Set(settled(context))).toEqual(new Set(["r1", "r2"]));
    });
    await inNew(async (context, world) => {
      world.kilobytes = 100;
      await start(context, world);
      await step(context, world);
      world.left = 1000;
      await report(context, world, BROUGHT);
      await step(context, world);
      expect(viewOf(context).stopped).toBe("no-room");
      expectNothingLeft(context, world);
    });
  });

  it("waits its turn while as many as may be are on their way, and counts no try for it", async () => {
    await inNew(async (context, world) => {
      world.busy = true;
      await start(context, world);
      for (let i = 0; i < 6; i++) await step(context, world);
      expect(world.started).toEqual([]);
      expect(viewOf(context)).toMatchObject({
        state: "running",
        waitUntil: null,
        code: { state: "coming", inLine: true },
      });
      world.busy = false;
      await step(context, world);
      expect(world.started).toHaveLength(1);
      expect(viewOf(context).code?.inLine).toBeUndefined();
    });
  });

  it("doesn't land for somebody who may no longer, or in another owner's repository", async () => {
    await inNew(async (context, world) => {
      await start(context, world);
      await step(context, world);
      await report(context, world, BROUGHT);
      const moved = {
        ...context,
        entity: { ...context.entity, ownerId: 22 },
      };
      await step(moved, world);
      expect(viewOf(context).stopped).toBe("access");
      expectNothingLeft(context, world);
    });
  });

  it("ends, and keeps what was pushed, where a push that had begun before it lands first", async () => {
    // Before the fetch begins, and once it has reported.
    for (const reported of [false, true])
      await inNew(async (context, world) => {
        await start(context, world);
        if (reported) {
          await step(context, world);
          await report(context, world, BROUGHT);
        }
        context.sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
          oid(9),
        );
        await step(context, world);
        expect(viewOf(context)).toMatchObject({
          state: "stopped",
          stopped: "code-refused",
          code: { refused: expect.stringContaining("already") as string },
        });
        expect(refs(context)).toEqual(["refs/heads/main"]);
        expect(PacksSql.select(context.sql)).toEqual([]);
        expect(PacksSql.selectJobRunning(context.sql)).toBe(false);
        if (reported) {
          expect(garbage(context)).toContain(jobOf(world).job.key);
          expect(settled(context)).toContain("r1");
        } else expect(world.started).toEqual([]);
        await canStill(bare(context), actOf(OWNER), "contents:write");
        expect(await step(context, world)).toBeUndefined();
      });
  });

  it("says in the log when code begins to come, and when that's over", async () => {
    const lines: unknown[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      if (typeof line === "string" && line.includes("githubCode"))
        lines.push(JSON.parse(line));
    });
    try {
      await inNew(async (context, world) => {
        const repo = "r" + String(context.entity.repoId);
        await start(context, world);
        await GithubImportOps.stop(context);
        await start(context, world);
        await step(context, world);
        await report(context, world, BROUGHT);
        await step(context, world);
        expect(lines).toMatchObject(
          ["coming", "missing", "coming", "here"].map((githubCode) => ({
            githubCode,
            repo,
          })),
        );
      });
    } finally {
      log.mockRestore();
    }
  });

  it("begins again when what came can't be written, and says so when it never can", async () => {
    await inNew(async (context, world) => {
      const twice = {
        ...BROUGHT,
        refs: [...BROUGHT.refs, { ...BROUGHT.refs[1], oid: oid(8) }],
      } as FetchResult;
      await start(context, world);
      await step(context, world);
      for (let i = 0; i < 4; i++) {
        expect(viewOf(context).state).toBe("running");
        await report(context, world, twice);
        await step(context, world);
        // As its row has it, though the landing had begun to make GitHub's the default.
        expect(context.entity.defaultBranch).toBe(
          RepoSql.select(context.sql)?.defaultBranch,
        );
        expect(context.entity.defaultBranch).not.toBe("trunk");
        expectNothingLeft(context, world);
        await step(context, world);
      }
      expect(world.started).toHaveLength(4);
      expect(viewOf(context).stopped).toBe("trouble");
    });
  });

  it("is the only code written until it's here, and leaves alone what a repository has", async () => {
    await inNew(async (context, world) => {
      const may = (action: "contents:read" | "contents:write") =>
        canStill(bare(context), actOf(OWNER), action);
      await start(context, world);
      await expect(may("contents:write")).rejects.toThrow(
        /still on its way from GitHub/,
      );
      await may("contents:read");
      await GithubImportOps.stop(context);
      await may("contents:write");
      // Pushed since: going on brings the rest, and none of the code.
      context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        oid(9),
      );
      expect((await start(context, world)).code).toBeUndefined();
      while ((await step(context, world)) !== undefined);
      expect(viewOf(context).state).toBe("done");
      expect(world.started).toEqual([]);
      expect(refs(context)).toEqual(["refs/heads/main"]);
    });
  });

  it("is seen as far as the engine has it, and as it was kept when the engine can't say", async () => {
    await inNew(async (context, world) => {
      await start(context, world);
      await step(context, world);
      world.progress = PROGRESS;
      expect((await GithubImportOps.viewNow(context))?.code).toMatchObject({
        state: "coming",
        step: "fetching",
        objects: { arrived: 40, of: 100 },
        bytes: 777,
        heardAt: 99,
      });
      world.progress = {
        ...PROGRESS,
        step: "checking",
        arrived: 100,
        resolved: 12,
      };
      expect((await GithubImportOps.viewNow(context))?.code).toMatchObject({
        step: "checking",
        objects: { arrived: 12, of: 100 },
      });
      world.progress = null;
      expect((await GithubImportOps.viewNow(context))?.code).toMatchObject({
        state: "coming",
        step: "asking",
      });
      // Done there, then reported, and the branches still to be written: all of it has arrived.
      const checking = { state: "coming", step: "checking" };
      world.ended = true;
      expect((await GithubImportOps.viewNow(context))?.code).toMatchObject(
        checking,
      );
      world.ended = false;
      await report(context, world, BROUGHT);
      expect((await GithubImportOps.viewNow(context))?.code).toMatchObject(
        checking,
      );
      await step(context, world);
      expect((await GithubImportOps.viewNow(context))?.code?.state).toBe(
        "here",
      );
    });
  });

  it("takes as many branches and tags as a fetch may bring", async () => {
    await inNew(async (context, world) => {
      await start(context, world);
      await step(context, world);
      const many = Array.from({ length: 5000 }, (_, i) => ({
        ref:
          i === 0
            ? "refs/heads/main"
            : `refs/${i % 2 === 0 ? "heads" : "tags"}/n${String(i)}`,
        oid: oid(i + 1),
        kind: "commit",
        peeled: null,
      }));
      await report(context, world, {
        ...BROUGHT,
        refs: many,
        head: "refs/heads/main",
      });
      await step(context, world);
      expect(viewOf(context).code?.here).toMatchObject({
        branches: 2500,
        tags: 2500,
      });
      expect(refs(context)).toHaveLength(5000);
    });
  });
});

describe("the engine's door to GitHub", () => {
  it("is told which project, with the token sealed for that fetch alone, only while it goes on", async () => {
    await inNew(async (context, world) => {
      await start(context, world, TOKEN);
      await step(context, world);
      const { id } = jobOf(world);
      const answer = await GithubImportOps.door(bare(context), id);
      if (!answer.may || answer.box === null) throw new Error("refused");
      expect(answer.repository).toBe("mona/hello");
      expect(JSON.stringify(answer)).not.toContain(TOKEN);
      const at = `github-fetch/r${String(context.entity.repoId)}/${id}`;
      expect(await openBox(TEST_KEYS.boxPrivate, at, answer.box)).toBe(TOKEN);
      expect(
        await openBox(TEST_KEYS.boxPrivate, at + "x", answer.box),
      ).toBeUndefined();
      const no = { may: false };
      expect(await GithubImportOps.door(bare(context), "another")).toEqual(no);
      expect(
        await GithubImportOps.door(
          bare({ ...context, entity: { ...context.entity, ownerId: 22 } }),
          id,
        ),
      ).toEqual(no);
      expect(
        await GithubImportOps.door(
          bare({ ...context, entity: { ...context.entity, state: "deleted" } }),
          id,
        ),
      ).toEqual(no);
      await GithubImportOps.stop(context);
      expect(await GithubImportOps.door(bare(context), id)).toEqual(no);
    });
  });

  it("is told no once the fetch has reported, and that there's no token where none was given", async () => {
    await inNew(async (context, world) => {
      await start(context, world);
      await step(context, world);
      const { id } = jobOf(world);
      expect(await GithubImportOps.door(bare(context), id)).toEqual({
        may: true,
        repository: "mona/hello",
        box: null,
      });
      await report(context, world, BROUGHT);
      expect(await GithubImportOps.door(bare(context), id)).toEqual({
        may: false,
      });
    });
  });
});
