// The files a copied project keeps in Git LFS (github-files-ops.ts, githost#1193), with stand-ins for GitHub and whoever
// pays, and R2 itself: today's come by themselves after the code, each checked, and one that doesn't come stops nothing.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectStub } from "@cloudflare/workers-types";
import type { LfsTold } from "@githost/engine/contract";
import { reads } from "@githost/directory/d1";
import { describe, expect, it } from "vitest";
import * as ActsSql from "../src/acts/acts-sql.ts";
import type * as GithubCode from "../src/github-import/github-code.ts";
import * as GithubFilesOps from "../src/github-import/github-files-ops.ts";
import * as GithubImportOps from "../src/github-import/github-import-ops.ts";
import * as GithubImportSql from "../src/github-import/github-import-sql.ts";
import type * as GithubImport from "../src/github-import/github-import.ts";
import type * as GithubLfsRead from "../src/github-import/github-lfs-read.ts";
import type * as GithubRead from "../src/github-import/github-read.ts";
import * as LfsOps from "../src/lfs/lfs-ops.ts";
import * as LfsSql from "../src/lfs/lfs-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { actOf } from "./fixtures/acts.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const OWNER = 11;
const HOST = "https://github-cloud.githubusercontent.com";

interface Kept {
  readonly oid: string;
  readonly text: string;
}

const encoder = new TextEncoder();

async function fileOf(text: string): Promise<Kept> {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  const oid = [...new Uint8Array(hash)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return { oid, text };
}

const files = (n: number, of = "photo"): Promise<Kept[]> =>
  Promise.all(
    Array.from({ length: n }, (_, i) => fileOf(`${of} ${String(i)}`)),
  );

const bytesOf = (kept: readonly Kept[]): number =>
  kept.reduce((n, f) => n + f.text.length, 0);

const told = (
  today: readonly Kept[],
  older: readonly Kept[] = [],
  more = 0,
): LfsTold => ({
  files: today.length + older.length + more,
  bytes: bytesOf([...today, ...older]),
  named: [...today, ...older].map((f) => [f.oid, f.text.length] as const),
  today: {
    files: today.length,
    bytes: bytesOf(today),
    paths: today.map((_, i) => `photos/${String(i)}.jpg`),
  },
});

interface World {
  /** Each address asked, with the key it was asked with. */
  readonly asked: { readonly url: string; readonly key: string | null }[];
  readonly reserved: number[];
  /** What's on GitHub, by SHA-256. */
  readonly there: Map<string, string>;
  /** GitHub's answer to the batch call in place of its own. */
  batch: (() => Response) | undefined;
  /** What it says of a file, in place of where it is. */
  object: ((oid: string) => object | undefined) | undefined;
  /** The host's answer for a file, in place of its bytes. */
  file: ((oid: string) => Response | undefined) | undefined;
  left: number;
  /** Run while a file is on its way. */
  meanwhile: (() => void) | undefined;
  /** A file that never comes. */
  hangs: Promise<never> | undefined;
  /** The copy's messages, taken from the queue as they're written, so the repository's own alarm runs none of them. */
  readonly due: Queued[];
}

interface Queued {
  readonly payload: string;
  readonly scheduled: number;
}

function take(context: Repo.Context, world: World): void {
  world.due.push(
    ...context.sql
      .exec<{ payload: string; scheduled: number }>(
        "DELETE FROM actor_queue WHERE type LIKE 'github-import/%' RETURNING payload, scheduled",
      )
      .toArray(),
  );
}

const github =
  (world: World): GithubLfsRead.Send =>
  async (url, init) => {
    world.asked.push({
      url,
      key: new Headers(init.headers).get("authorization"),
    });
    expect(init.redirect).toBe("manual");
    if (url === "https://github.com/mona/hello.git/info/lfs/objects/batch") {
      if (world.batch !== undefined) return world.batch();
      if (typeof init.body !== "string") throw new Error("no body");
      const body = JSON.parse(init.body) as {
        objects: { oid: string; size: number }[];
      };
      return Response.json({
        objects: body.objects.map(({ oid, size }) => ({
          oid,
          size,
          ...(world.object?.(oid) ??
            (world.there.has(oid)
              ? { actions: { download: { href: `${HOST}/${oid}?signed=1` } } }
              : { error: { code: 404, message: "Object does not exist" } })),
        })),
      });
    }
    const at = new URL(url);
    if (at.origin !== HOST) throw new Error("asked " + at.origin);
    world.meanwhile?.();
    await world.hangs;
    const oid = at.pathname.slice(1);
    return world.file?.(oid) ?? new Response(world.there.get(oid));
  };

const lists: GithubRead.Send = () => Promise.resolve(Response.json([]));

let nextRepo = 13_900;

/** A repository whose copy just had its code land, with `lfs` in it, and `fn`. */
async function inCopy(
  lfs: LfsTold | null,
  there: readonly Kept[],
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
      name: "files" + String(repoId),
      visibility: "private",
    }),
  });
  expect(made.status).toBe(201);
  const world: World = {
    asked: [],
    reserved: [],
    there: new Map(there.map((f) => [f.oid, f.text])),
    batch: undefined,
    object: undefined,
    file: undefined,
    left: 1e9,
    meanwhile: undefined,
    hangs: undefined,
    due: [],
  };
  await runInDurableObject(stub, async (instance: RepoDomain) => {
    const own = instance.initContext(reads(env.directory));
    if (own === undefined) throw new Error("not constructed");
    const context: Repo.Context = {
      ...own,
      ports: {
        ...own.ports,
        tenant: {
          ...own.ports.tenant,
          reserve: (_tenant, body) => {
            world.reserved.push(body.bytes);
            return Promise.resolve(
              body.bytes > world.left
                ? { ok: false, reason: "over-limit", message: "No room" }
                : { ok: true, reservationId: "r1", bytes: body.bytes },
            );
          },
        },
      },
    };
    context.sql.exec(
      "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
      "7".repeat(40),
    );
    const begun = await GithubImportOps.start(
      context,
      actOf(OWNER),
      { repository: "mona/hello", token },
      lists,
    );
    const run = GithubImportSql.select(context.sql)?.run;
    if (run === undefined) throw new Error("no copy");
    expect(begun.files).toBeUndefined();
    context.storage.transactionSync(() => {
      GithubImportSql.setCode(
        context.sql,
        run,
        { state: "here", step: "checking", bytes: 1, heardAt: 1 },
        null,
      );
      GithubFilesOps.begin(context, run, lfs);
      take(context, world);
    });
    await fn(context, world);
  });
}

/** The copy's queued messages taken and run; when the last was due, or undefined when there was none. */
async function step(
  context: Repo.Context,
  world: World,
): Promise<number | undefined> {
  take(context, world);
  const rows = world.due.splice(0);
  for (const row of rows)
    await GithubImportOps.step(
      { context, claims: undefined, iss: undefined },
      JSON.parse(row.payload) as
        | GithubCode.StepMessage
        | GithubCode.FilesMessage,
      lists,
      github(world),
    );
  take(context, world);
  return rows.at(-1)?.scheduled;
}

function viewOf(context: Repo.Context): GithubImport.View {
  const view = GithubImportOps.view(context);
  if (view === null) throw new Error("no copy");
  return view;
}

function filesOf(context: Repo.Context): GithubImport.Files {
  const shown = viewOf(context).files;
  if (shown === undefined) throw new Error("no files");
  return shown;
}

async function finish(context: Repo.Context, world: World): Promise<void> {
  for (let n = 0; viewOf(context).state === "running"; n++) {
    if (n > 100) throw new Error("it goes on for good");
    await step(context, world);
  }
}

const isHere = (context: Repo.Context, file: Kept): boolean =>
  LfsSql.select(context.sql, file.oid)?.state === "here";

async function stored(context: Repo.Context, file: Kept): Promise<unknown> {
  const held = LfsSql.select(context.sql, file.oid);
  const object =
    held === undefined ? null : await context.env.packs.get(held.key);
  return object === null ? null : await object.text();
}

/** Files whose room is held with nothing in it. */
const expected = (context: Repo.Context): number =>
  Number(
    context.sql
      .exec("SELECT COUNT(*) AS n FROM lfs_objects WHERE state = 'expected'")
      .one()["n"],
  );

describe("the files a project keeps in Git LFS", () => {
  it("come after the code, today's alone, and the older ones once somebody asks", async () => {
    const [today, older] = [await files(20), await files(3, "old")];
    await inCopy(
      told(today, older),
      [...today, ...older],
      async (context, world) => {
        expect(filesOf(context)).toMatchObject({
          state: "coming",
          today: { files: 20, bytes: bytesOf(today), came: 0 },
          older: { files: 3, came: 0, wanted: false },
        });
        expect(LfsSql.countMissing(context.sql).files).toBe(23);
        // The step hands over to theirs, which brings as many as one may.
        await step(context, world);
        await step(context, world);
        expect(filesOf(context).today.came).toBe(GithubFilesOps.FILES);
        await finish(context, world);
        expect(viewOf(context).state).toBe("done");
        expect(filesOf(context)).toMatchObject({
          state: "here",
          today: { files: 20, came: 20, cameBytes: bytesOf(today) },
          older: { files: 3, came: 0, wanted: false },
          left: {},
          names: [],
        });
        for (const file of today)
          expect(await stored(context, file)).toBe(file.text);
        expect(LfsSql.countMissing(context.sql).files).toBe(3);
        expect(world.asked.some((a) => a.url.includes(older[0]!.oid))).toBe(
          false,
        );
        // A copy that's done goes on for them alone.
        await expect(
          GithubImportOps.start(
            context,
            actOf(OWNER),
            { repository: "mona/hello", token: undefined },
            lists,
          ),
        ).rejects.toMatchObject({ type: "done" });
        await GithubImportOps.start(
          context,
          actOf(OWNER),
          { repository: "mona/hello", token: undefined, older: true },
          lists,
        );
        await finish(context, world);
        expect(filesOf(context)).toMatchObject({
          state: "here",
          older: { files: 3, came: 3, wanted: true },
        });
        expect(LfsSql.countMissing(context.sql).files).toBe(0);
        expect(expected(context)).toBe(0);
      },
    );
  });

  it("are asked for with the person's token on github.com alone, and never kept or said with their address", async () => {
    const today = await files(2);
    await inCopy(
      told(today),
      today,
      async (context, world) => {
        await finish(context, world);
        const keyed = world.asked.filter((a) => a.key !== null);
        expect(keyed.length).toBeGreaterThan(0);
        for (const { url, key } of keyed) {
          expect(new URL(url).origin).toBe("https://github.com");
          expect(key).toBe(`Basic ${btoa("x-access-token:ghs_theirs")}`);
        }
        const row = JSON.stringify(GithubImportSql.select(context.sql));
        expect(row).not.toContain("signed");
      },
      "ghs_theirs",
    );
  });

  it("aren't fetched from another host, over http, or with a header GitHub's answer names", async () => {
    const today = await files(4);
    const [a, b, c] = today;
    await inCopy(told(today), today, async (context, world) => {
      world.object = (oid) => {
        const at = (href: string, header = {}): object => ({
          actions: { download: { href, header } },
        });
        if (oid === a?.oid) return at(`https://example.com/${oid}`);
        if (oid === b?.oid)
          return at(`http://github-cloud.githubusercontent.com/${oid}`);
        if (oid === c?.oid) return at(`${HOST}/${oid}`, { authorization: "x" });
        return undefined;
      };
      await finish(context, world);
      expect(viewOf(context).state).toBe("done");
      expect(filesOf(context)).toMatchObject({
        state: "missing",
        today: { came: 1 },
        left: { refused: { today: 3, older: 0 } },
        names: ["photos/0.jpg", "photos/1.jpg", "photos/2.jpg"],
      });
      const hosts = new Set(world.asked.map((q) => new URL(q.url).origin));
      expect([...hosts].toSorted()).toEqual([HOST, "https://github.com"]);
    });
  });

  it("are taken only where they're what their pointer says, and one that keeps failing is left", async () => {
    const today = await files(5);
    await inCopy(told(today), today, async (context, world) => {
      const [wrong, short, long, cut] = today;
      world.file = (oid) => {
        if (oid === wrong?.oid)
          return new Response("x".repeat(wrong.text.length));
        if (oid === short?.oid) return new Response("p");
        if (oid === long?.oid) return new Response(long.text + " and more");
        if (oid === cut?.oid)
          return new Response(null, {
            status: 302,
            headers: { location: "https://example.com/" },
          });
        return undefined;
      };
      await finish(context, world);
      expect(filesOf(context)).toMatchObject({
        state: "missing",
        today: { came: 1 },
        left: { trouble: { today: 4, older: 0 } },
      });
      for (const file of today.slice(0, 4))
        expect(isHere(context, file)).toBe(false);
      // Three tries each, and no room held for what won't come.
      const tries = world.asked.filter((q) => q.url.includes(wrong!.oid));
      expect(tries).toHaveLength(3);
      expect(expected(context)).toBe(0);
      // Asked again later, only for those.
      world.file = undefined;
      world.asked.length = 0;
      await GithubImportOps.start(
        context,
        actOf(OWNER),
        { repository: "mona/hello", token: undefined },
        lists,
      );
      await finish(context, world);
      expect(filesOf(context)).toMatchObject({
        state: "here",
        today: { files: 5, came: 5 },
        left: {},
        names: [],
      });
      expect(world.asked.some((q) => q.url.includes(today[4]!.oid))).toBe(
        false,
      );
    });
  });

  it("GitHub doesn't have, or githost can't name, are counted and not asked for again", async () => {
    const today = await files(3);
    await inCopy(
      told(today, [], 7),
      today.slice(0, 2),
      async (context, world) => {
        await finish(context, world);
        expect(filesOf(context)).toMatchObject({
          state: "missing",
          today: { files: 3, came: 2 },
          left: {
            gone: { today: 1, older: 0 },
            "too-many": { today: 0, older: 7 },
          },
          names: ["photos/2.jpg"],
        });
        await expect(
          GithubImportOps.start(
            context,
            actOf(OWNER),
            { repository: "mona/hello", token: undefined },
            lists,
          ),
        ).rejects.toMatchObject({ type: "done" });
      },
    );
  });

  it("stay on GitHub together where its owner's allowance is used up, or it refuses", async () => {
    const today = await files(30);
    for (const [status, message, why] of [
      [403, "This repository exceeded its LFS budget.", "allowance"],
      [403, "This repository is over its data quota.", "allowance"],
      [403, "Forbidden", "refused"],
      [404, "Not Found", "refused"],
    ] as const)
      await inCopy(told(today), today, async (context, world) => {
        world.batch = () => Response.json({ message }, { status });
        await finish(context, world);
        expect(viewOf(context).state).toBe("done");
        expect(world.asked).toHaveLength(1);
        expect(filesOf(context)).toMatchObject({
          state: "missing",
          left: { [why]: { today: 30, older: 0 } },
        });
      });
  });

  it("wait when GitHub says it's asked too much, and are left after its own trouble again and again", async () => {
    const today = await files(2);
    await inCopy(told(today), today, async (context, world) => {
      await step(context, world);
      world.batch = () =>
        new Response(null, { status: 429, headers: { "retry-after": "90" } });
      const before = Date.now();
      await step(context, world);
      world.batch = undefined;
      const due = await step(context, world);
      expect(due).toBeGreaterThanOrEqual(before + 90_000);
      expect(filesOf(context).today.came).toBe(2);
    });
    await inCopy(told(today), today, async (context, world) => {
      world.batch = () => new Response(null, { status: 502 });
      await finish(context, world);
      expect(viewOf(context).state).toBe("done");
      expect(world.asked).toHaveLength(4);
      expect(filesOf(context).left).toEqual({
        trouble: { today: 2, older: 0 },
      });
    });
  });

  it("wait too where GitHub says it in the way of its API: a 403 with nothing left, and when it starts over", async () => {
    const today = await files(2);
    await inCopy(told(today), today, async (context, world) => {
      await step(context, world);
      const reset = Math.ceil(Date.now() / 1000) + 300;
      world.batch = () =>
        new Response(null, {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(reset),
          },
        });
      await step(context, world);
      world.batch = undefined;
      expect(await step(context, world)).toBeGreaterThanOrEqual(reset * 1000);
      expect(filesOf(context).today.came).toBe(2);
    });
  });

  it("count a try as it begins, so one whose alarm ends each time is left after three", async () => {
    const today = await files(1);
    await inCopy(told(today), today, async (context, world) => {
      await step(context, world);
      const row = GithubImportSql.select(context.sql);
      if (row === undefined) throw new Error("no copy");
      const access = { context, claims: undefined, iss: undefined };
      const next = (): Promise<void> =>
        GithubImportOps.step(
          access,
          { type: "github-import/files", run: row.run },
          lists,
          github(world),
        );
      // The file never comes, and nothing after it runs: what an alarm that's ended leaves.
      world.hangs = new Promise<never>(() => undefined);
      for (let n = 1; n <= 3; n++) {
        void next();
        while (world.asked.length < 2 * n) await scheduler.wait(1);
      }
      expect(filesOf(context).left).toEqual({});
      await next();
      expect(world.asked).toHaveLength(6);
      expect(filesOf(context).left).toEqual({
        trouble: { today: 1, older: 0 },
      });
      expect(expected(context)).toBe(0);
    });
  });

  it("hold no room for the files of a step that ended with its alarm, once the next takes others", async () => {
    const today = await files(2 * GithubFilesOps.FILES);
    await inCopy(told(today), today, async (context, world) => {
      await step(context, world);
      world.hangs = new Promise<never>(() => undefined);
      void step(context, world);
      while (world.asked.length < 4) await scheduler.wait(1);
      expect(expected(context)).toBe(GithubFilesOps.FILES);
      world.hangs = undefined;
      const run = GithubImportSql.select(context.sql)?.run ?? "";
      await GithubImportOps.step(
        { context, claims: undefined, iss: undefined },
        { type: "github-import/files", run },
        lists,
        github(world),
      );
      expect(filesOf(context).today.came).toBe(GithubFilesOps.FILES);
      expect(expected(context)).toBe(0);
    });
  });

  it("are told as coming, to whoever asks for one, only while the copy is to bring it", async () => {
    const today = await files(GithubFilesOps.FILES + 1);
    const older = await files(1, "older");
    const all = [...today, ...older];
    await inCopy(told(today, older), all, async (context, world) => {
      const standing = async (): Promise<string[]> => {
        const said = await LfsOps.batch(
          {
            context,
            claims: {
              kind: "user",
              id: OWNER,
              login: "mona",
              owner: null,
              chain: [],
              token: null,
              grantVersion: null,
              credential: { kind: "signed-in" },
              session: null,
            },
            iss: "auth",
          },
          {
            operation: "download",
            files: all.map((f) => ({ oid: f.oid, bytes: f.text.length })),
          },
          Date.now(),
        );
        if (!("files" in said)) throw new Error("no answer");
        return said.files.map((f) =>
          f.is === "missing" && f.coming === true ? "coming" : f.is,
        );
      };
      const n = GithubFilesOps.FILES;
      const here = Array<string>(n).fill("here");
      expect(await standing()).toEqual([
        ...Array<string>(n + 1).fill("coming"),
        "missing",
      ]);
      // The code's own step, then the files' first.
      await step(context, world);
      await step(context, world);
      expect(await standing()).toEqual([...here, "coming", "missing"]);
      await GithubImportOps.stop(context);
      expect(await standing()).toEqual([...here, "missing", "missing"]);
    });
  });

  it("hold no room between tries", async () => {
    const today = await files(1);
    await inCopy(told(today), today, async (context, world) => {
      world.file = () => new Response(null, { status: 500 });
      await step(context, world);
      await step(context, world);
      expect(world.asked).toHaveLength(2);
      expect(filesOf(context).state).toBe("coming");
      expect(expected(context)).toBe(0);
    });
  });

  it("that don't fit are left, and smaller ones still come", async () => {
    const video = await fileOf("a video ".repeat(100));
    const today = [video, ...(await files(6))];
    await inCopy(told(today), today, async (context, world) => {
      world.left = 100;
      await finish(context, world);
      expect(viewOf(context).state).toBe("done");
      expect(filesOf(context)).toMatchObject({
        today: { files: 7, came: 6 },
        left: { "no-room": { today: 1, older: 0 } },
        names: ["photos/0.jpg"],
      });
      expect(expected(context)).toBe(0);
    });
  });

  it("stop with the copy, with no room held, and go on from there", async () => {
    const today = await files(8);
    await inCopy(told(today), today, async (context, world) => {
      await step(context, world);
      let isStopped = false;
      world.meanwhile = () => {
        if (isStopped) return;
        isStopped = true;
        void GithubImportOps.stop(context);
      };
      await step(context, world);
      world.meanwhile = undefined;
      expect(viewOf(context)).toMatchObject({
        state: "stopped",
        stopped: "asked",
      });
      const { came } = filesOf(context).today;
      expect(came).toBeLessThan(8);
      expect(expected(context)).toBe(0);
      expect(filesOf(context).stepAt).toBeUndefined();
      await GithubImportOps.start(
        context,
        actOf(OWNER),
        { repository: "mona/hello", token: undefined },
        lists,
      );
      await finish(context, world);
      expect(filesOf(context)).toMatchObject({
        state: "here",
        today: { files: 8, came: 8, cameBytes: bytesOf(today) },
      });
    });
  });

  it("can still be brought where a release that doesn't know of them finished the copy", async () => {
    const today = await files(2);
    await inCopy(told(today), today, async (context, world) => {
      const run = GithubImportSql.select(context.sql)?.run ?? "";
      context.sql.exec("UPDATE github_import SET pulls = 1, releases = 1");
      GithubImportSql.end(context.sql, run, null, Date.now());
      await GithubImportOps.start(
        context,
        actOf(OWNER),
        { repository: "mona/hello", token: undefined },
        lists,
      );
      await finish(context, world);
      expect(viewOf(context).state).toBe("done");
      expect(filesOf(context)).toMatchObject({
        state: "here",
        today: { came: 2 },
      });
    });
  });

  it("are nothing to a project that has none, and their names are told to whoever may read the code", async () => {
    await inCopy(null, [], async (context, world) => {
      expect(viewOf(context).files).toBeUndefined();
      await finish(context, world);
      expect(world.asked).toEqual([]);
    });
    const today = await files(1);
    await inCopy(told(today), [], async (context, world) => {
      await finish(context, world);
      const by = ActsSql.select(
        context.sql,
        GithubImportSql.select(context.sql)?.act ?? 0,
      ).accountId;
      expect(GithubImportOps.view(context, by)?.files?.names).toHaveLength(1);
      expect(GithubImportOps.view(context, 999)?.files?.names).toEqual([]);
      expect(GithubImportOps.standing(context, false)?.files?.names).toEqual(
        [],
      );
      expect(
        GithubImportOps.standing(context, true)?.files?.names,
      ).toHaveLength(1);
    });
  });
});
