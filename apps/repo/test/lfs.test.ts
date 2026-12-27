// The contents of files kept in Git LFS (githost#601), over HTTP in the Workers runtime: RepoService's
// routes as the git Worker calls them, the repository's object with the Tenant's role and storage from
// fakes, and the pool's R2. Covers who may send a file and read one, on public and private
// repositories; what's reserved and counted; an upload that's never finished; and what a purge deletes,
// alone and in a fork network.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import { reads } from "@githost/directory/d1";
import type { Principal } from "@githost/lib/claims";
import * as Acts from "../src/acts/acts.ts";
import * as ActsSql from "../src/acts/acts-sql.ts";
import * as LfsActor from "../src/lfs/lfs-actor.ts";
import * as LfsBorrow from "../src/lfs/lfs-borrow.ts";
import * as LfsClient from "../src/lfs/lfs-client.ts";
import * as LfsCopy from "../src/lfs/lfs-copy.ts";
import * as LfsSql from "../src/lfs/lfs-sql.ts";
import type * as Lfs from "../src/lfs/lfs.ts";
import { EXPECTED_MS, MAX_BATCH, MAX_LENT } from "../src/lfs/lfs.ts";
import { pointerBlob } from "../src/lfs/lfs-use.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import type { GitAccess, Refused } from "../src/packs/packs.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import * as RepoSql from "../src/repo/repo-sql.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as StoredSql from "../src/stored/stored-sql.ts";
import type * as Reach from "../src/tenant/reach/reach.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { ownRowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const OWNER = 61_011;
const WRITER = 61_022;
const READER = 61_033;
const STRANGER = 61_044;
const ROLES: ReadonlyMap<number, Reach.RoleAnswer["role"]> = new Map([
  [WRITER, "write"],
  [READER, "read"],
]);

type Stub = DurableObjectStub<RepoDomain>;

interface World {
  readonly repoId: number;
  readonly name: { readonly owner: string; readonly name: string };
  readonly stub: Stub;
  /** The bytes each reservation asked for. */
  readonly reserved: number[];
  /** Whether the owner's storage is full. */
  full: boolean;
}

let nextRepo = 61_200;

async function repo(
  visibility: "public" | "private" = "public",
): Promise<World> {
  const repoId = nextRepo++;
  const name = "lfs-" + String(repoId);
  const stub = env.RepoDomain.getByName("r" + String(repoId)) as Stub;
  const world: World = {
    repoId,
    name: { owner: "lfsowner", name },
    stub,
    reserved: [],
    full: false,
  };
  await runInDurableObject(stub, (instance: RepoDomain) => {
    const ports = instance.portsOf(reads(env.directory));
    instance.ports = {
      ...ports,
      tenant: {
        ...ports.tenant,
        role: async (_t, q) => ({
          role: ROLES.get(q.accountId) ?? null,
          inside: ROLES.has(q.accountId),
          epoch: 1,
          refs: [],
          paths: [],
          countsAs: null,
          named: false,
          blocked: false,
          cappedBy: null,
          version: 0,
          ended: false,
          stopped: null,
          teams: [],
          shutOut: false,
          org: false,
        }),
        reserve: async (_t, r) => {
          world.reserved.push(r.bytes);
          return world.full
            ? { ok: false, reason: "over-limit", message: "storage is full" }
            : { ok: true, reservationId: "res-" + String(repoId) };
        },
        settle: () => Promise.resolve(),
        audit: () => Promise.resolve(),
        deliver: async (_t, b) => ({
          acked: b.events.at(-1)?.seq ?? 0,
          refused: [],
        }),
      },
    };
  });
  await addRepo(env.directory, {
    ownerId: OWNER,
    owner: "lfsowner",
    repoId,
    name,
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: {
      Authorization:
        "Bearer " +
        (await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "construct", anonymous: true },
        })),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name,
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return world;
}

const person = (id: number, token: Principal["token"] = null): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

/** The git Worker's way to RepoService for `who` (null: signed out). `r2`: with keys to sign for R2. */
async function as(
  who: number | null,
  purpose: "fetch" | "push" | "code",
  r2 = false,
  token: Principal["token"] = null,
): Promise<GitAccess> {
  const claim = await testSeal({
    ...(purpose === "code"
      ? { iss: "web", key: TEST_KEYS.webPrivate }
      : { iss: "git", key: TEST_KEYS.gitPrivate }),
    sub:
      who === null
        ? { kind: "service", purpose, anonymous: true }
        : {
            kind: "service",
            purpose,
            on: await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: person(who, token),
            }),
          },
  });
  const bindings = r2
    ? {
        ...env,
        R2_S3_ENDPOINT: "https://acct.r2.example",
        R2_BUCKET: "packs",
        R2_ACCESS_KEY_ID: "id",
        R2_SECRET_ACCESS_KEY: "secret",
      }
    : env;
  return {
    claim,
    RepoService: {
      fetch: (input, init) =>
        handleRepoService(new Request(input, init), bindings),
      connect: () => {
        throw new Error("no sockets here");
      },
    },
  };
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

async function fileOf(text: string): Promise<Lfs.Asked> {
  const bytes = bytesOf(text);
  return { oid: await sha256(bytes), bytes: bytes.length };
}

const stream = (text: string): ReadableStream<Uint8Array> => {
  const { body } = new Response(bytesOf(text));
  if (body === null) throw new Error("no body");
  return body;
};

const upload = async (
  w: World,
  who: number | null,
  files: readonly Lfs.Asked[],
  r2 = false,
): Promise<Lfs.BatchTold> =>
  LfsClient.batch(await as(who, "push", r2), w.name, {
    operation: "upload",
    files,
  });

const download = async (
  w: World,
  who: number | null,
  files: readonly Lfs.Asked[],
  r2 = false,
): Promise<Lfs.BatchTold> =>
  LfsClient.batch(await as(who, "fetch", r2), w.name, {
    operation: "download",
    files,
  });

/** What a batch says of each file, or its refusal's word. */
const said = (told: Lfs.BatchTold): readonly string[] | string =>
  "files" in told
    ? told.files.map((f) => f.is)
    : "refused" in told
      ? told.refused
      : told.overLimit;

/** The whole of git-lfs's push of `text`, its bytes through githost. */
async function push(w: World, text: string): Promise<Lfs.Asked> {
  const file = await fileOf(text);
  expect(said(await upload(w, WRITER, [file]))).toEqual(["wanted"]);
  const git = await as(WRITER, "push");
  expect(
    await LfsClient.write(
      git,
      w.name,
      { oid: file.oid },
      stream(text),
      String(file.bytes),
    ),
  ).toEqual({ stored: true });
  expect(await LfsClient.verify(git, w.name, file)).toEqual({ here: true });
  return file;
}

function inside<T>(
  w: World,
  act: (context: Repo.Context) => T | Promise<T>,
): Promise<T> {
  return runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.initContext(reads(env.directory));
    if (context === undefined) throw new Error("the repository isn't made");
    return await act(context);
  });
}

const stored = (w: World): Promise<number> =>
  inside(w, ({ sql }) => RepoSql.selectStored(sql).bytes);

/** Run what's queued as if `ms` had passed for this repository's files. */
async function later(w: World, ms: number): Promise<void> {
  await runInDurableObject(
    w.stub,
    async (instance: RepoDomain, state: DurableObjectState) => {
      const { sql } = state.storage;
      sql.exec("UPDATE lfs_objects SET at = at - ?", ms);
      sql.exec("UPDATE lfs_gone SET after = after - ?", ms);
      for (let i = 0; i < 4; i++) {
        sql.exec(
          "UPDATE actor_queue SET scheduled = 0 WHERE type LIKE 'lfs/%'",
        );
        await instance.alarm();
      }
    },
  );
}

/** The rest of a purge, once nothing it waits for is left. */
async function purge(w: World): Promise<void> {
  for (let step = 0; step < 5; step++)
    if ((await inside(w, LfsActor.purgeStep)) === "done") return;
  throw new Error("the purge didn't end");
}

const keysIn = async (w: World): Promise<string[]> =>
  (
    await env.packs.list({ prefix: "lfs/r" + String(w.repoId) + "/" })
  ).objects.map((o) => o.key);

/** `w` in the fork network that `root` began. */
const inNetwork = (root: World, w: World): Promise<void> =>
  inside(w, ({ sql }) => {
    ForksSql.setNetwork(sql, root.repoId);
  });

/** `w` started from `template` by account `by`, its commits naming `files`. */
async function startFrom(
  w: World,
  template: World,
  files: readonly Lfs.Asked[],
  by: number,
): Promise<void> {
  await inside(w, (context) => {
    context.storage.transactionSync(() => {
      const act = ActsSql.put(context.sql, {
        ...Acts.nobody,
        accountId: by,
        credential: {
          ...Acts.nobody.credential,
          kind: "signed-in",
          scopes: null,
        },
      });
      LfsCopy.start(
        context.sql,
        { named: files.map((f) => [f.oid, f.bytes] as const) },
        { from: template.repoId, reader: act, maker: act },
      );
    });
  });
  await later(w, 0);
}

/** What the repository counts, summed again from its rows. */
const recounted = (sql: Repo.Context["sql"]): number =>
  StoredSql.recount(sql).bytes;

/** The file's contents, as somebody who may read `w` gets them. */
async function text(w: World, file: Lfs.Asked): Promise<string> {
  const got = await LfsClient.read(await as(READER, "fetch"), w.name, file);
  if ("refused" in got) throw new Error(got.message);
  return await new Response(got.body).text();
}

describe("files kept in Git LFS", () => {
  it("copies a template's large files a few at a time by size, and one of any size", () => {
    const named = (...sizes: number[]) =>
      sizes.map((bytes, i) => ({ oid: String(i), bytes }));
    const sizes = (...of: number[]) =>
      LfsCopy.stepOf(named(...of)).map((f) => f.bytes);
    const large = LfsCopy.COPIED_BYTES;
    expect(sizes()).toEqual([]);
    expect(sizes(1, 2, 3, 4)).toEqual([1, 2, 3, 4]);
    expect(sizes(5 * large, 1)).toEqual([5 * large]);
    expect(sizes(1, large - 1, 1)).toEqual([1, large - 1]);
  });

  it("takes a file, and gives it back to whoever may read the repository", async () => {
    const w = await repo();
    const file = await push(w, "a large picture");
    expect(w.reserved).toEqual([file.bytes]);
    expect(await stored(w)).toBe(file.bytes);

    for (const who of [READER, STRANGER, null]) {
      const told = await download(w, who, [file]);
      expect(said(told)).toEqual(["here"]);
      const got = await LfsClient.read(await as(who, "fetch"), w.name, file);
      if ("refused" in got) throw new Error(got.message);
      expect(got.length).toBe(String(file.bytes));
      expect(await new Response(got.body).text()).toBe("a large picture");
    }
  });

  it("gives a surface what git would for the same person, and takes nothing from one", async () => {
    const open = await repo();
    const closed = await repo("private");
    const file = await push(open, "shown on its page");
    const secret = await push(closed, "shown to its readers");
    const asked = { operation: "download", files: [secret] } as const;
    for (const [who, answer] of [
      [READER, ["here"]],
      [STRANGER, "not-found"],
      [null, "auth"],
    ] as const) {
      const web = await as(who, "code");
      expect(said(await LfsClient.batch(web, closed.name, asked))).toEqual(
        answer,
      );
      const got = await LfsClient.read(web, open.name, file);
      if ("refused" in got) throw new Error(got.message);
      expect(await new Response(got.body).text()).toBe("shown on its page");
      const hidden = await LfsClient.read(web, closed.name, secret);
      expect("refused" in hidden ? hidden.refused : "here").toBe(
        who === READER ? "here" : answer,
      );
    }
    const web = await as(WRITER, "code");
    await expect(
      LfsClient.batch(web, open.name, { operation: "upload", files: [file] }),
    ).rejects.toMatchObject({ status: 403 });
    await expect(LfsClient.verify(web, open.name, file)).rejects.toMatchObject({
      status: 403,
    });
  });

  it("gives somebody's limited token a private repository's files only where it reads its contents", async () => {
    const w = await repo("private");
    const file = await push(w, "shown to its readers");
    const asked = { operation: "download", files: [file] } as const;
    for (const [scopes, batch, read] of [
      [{ metadata: "read", issues: "write" }, "forbidden", "forbidden"],
      [{ contents: "read" }, ["here"], "here"],
    ] as const) {
      const limited = await as(READER, "fetch", false, {
        id: "t1",
        scopes,
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      });
      expect(said(await LfsClient.batch(limited, w.name, asked))).toEqual(
        batch,
      );
      const got = await LfsClient.read(limited, w.name, file);
      expect("refused" in got ? got.refused : "here").toBe(read);
      if (!("refused" in got)) await got.body?.cancel();
    }
  });

  it("removes a file for good for an administrator alone, and says so to whoever asks for it", async () => {
    const w = await repo();
    const [file, other] = [await push(w, "a secret"), await push(w, "kept")];
    const access = async (who: number) => ({
      RepoDomain: env.RepoDomain,
      token: await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: person(who),
      }),
    });
    const remove = async (who: number) =>
      LfsClient.remove(await access(who), w.repoId, file.oid, false);
    await expect(remove(WRITER)).rejects.toMatchObject({ status: 403 });
    expect(await text(w, file)).toBe("a secret");
    await remove(OWNER);
    const told = await download(w, READER, [file, other]);
    expect(said(told)).toEqual(["missing", "here"]);
    const first = "files" in told ? told.files[0] : undefined;
    expect(first?.is === "missing" && first.removed !== undefined).toBe(true);
    await expect(
      LfsClient.read(await as(READER, "fetch"), w.name, file),
    ).rejects.toMatchObject({ status: 404 });
    expect(await stored(w)).toBe(other.bytes);
    expect(await inside(w, ({ sql }) => recounted(sql))).toBe(other.bytes);
    expect(await inside(w, ({ sql }) => LfsSql.countMissing(sql).files)).toBe(
      1,
    );
    await expect(remove(OWNER)).rejects.toMatchObject({ status: 404 });
    // Its bytes go once no address signed for it works, and the other's stay.
    await later(w, EXPECTED_MS + 60_000);
    expect(await keysIn(w)).toHaveLength(1);
    // Whoever still has it may send it again, and hears that it was removed.
    const again = await upload(w, WRITER, [file, await fileOf("never here")]);
    expect(said(again)).toEqual(["wanted", "wanted"]);
    expect(
      "files" in again
        ? again.files.map((f) => f.is === "wanted" && f.removed !== undefined)
        : again,
    ).toEqual([true, false]);
    // Who removed it, for those who may write.
    const { removed } = {
      removed: undefined,
      ...(await LfsClient.stand(await access(WRITER), w.repoId, file.oid)),
    };
    expect(removed).toMatchObject({ by: { accountId: OWNER } });
    await expect(
      LfsClient.stand(await access(READER), w.repoId, file.oid),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("says first where the default branch uses a file, and removes it for whoever was told", async () => {
    const w = await repo();
    const file = await push(w, "in every clone");
    const access = {
      RepoDomain: env.RepoDomain,
      token: await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: person(OWNER),
      }),
    };
    const remove = (inUse: boolean) =>
      LfsClient.remove(access, w.repoId, file.oid, inUse);
    const stands = () => LfsClient.stand(access, w.repoId, file.oid);
    expect(await stands()).toEqual({
      here: true,
      use: { files: 0, paths: [] },
    });

    const tip = "c0".repeat(20);
    await inside(w, ({ sql }) => {
      sql.exec(
        "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
        tip,
      );
    });
    const blob = await pointerBlob(file);
    const asked: unknown[] = [];
    let answer: { readonly paths: readonly string[]; readonly whole: boolean };
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const { ports } = instance;
      if (ports === undefined) throw new Error("no ports");
      instance.ports = {
        ...ports,
        engine: {
          ...ports.engine,
          code: async <T>(_grant: unknown, action: string, params: unknown) => {
            asked.push([action, params]);
            return {
              ok: true,
              value: {
                entries: [
                  // What an engine that doesn't know `blob` would list too.
                  { path: "README.md", type: "blob", oid: tip },
                  ...answer.paths.map((path) => ({
                    path,
                    type: "blob",
                    oid: blob,
                  })),
                ],
                truncated: !answer.whole,
              } as T,
            };
          },
        },
      };
    });
    answer = { paths: ["a.mov", "b/a.mov"], whole: true };
    await expect(remove(false)).rejects.toMatchObject({
      status: 409,
      type: "lfs-in-use",
      message: expect.stringMatching(
        /^main uses this file, as a\.mov and 1 more\. /,
      ) as string,
    });
    // The blob git-lfs's pointer to it is, as `git hash-object` names it.
    expect(asked).toEqual([
      [
        "tree",
        {
          commit: tip,
          path: "",
          recursive: true,
          blob,
        },
      ],
    ]);
    expect(
      await pointerBlob({ oid: "4d7a2146".repeat(8), bytes: 12_345 }),
    ).toBe("77ac14e76906133fea140fadb42d12060ff47448");
    // Not found is an answer only from the whole tree.
    answer = { paths: [], whole: false };
    await expect(remove(false)).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(
        /couldn't tell whether main uses/,
      ) as string,
    });
    expect(await text(w, file)).toBe("in every clone");
    answer = { paths: ["a.mov"], whole: true };
    await remove(true);
    expect(said(await download(w, READER, [file]))).toEqual(["missing"]);
  });

  it("keeps a removed file removed, whatever a fork that still has it opens or merges, until it's sent", async () => {
    const [base, fork] = [await repo(), await repo()];
    await inNetwork(base, base);
    await inNetwork(base, fork);
    const secret = await push(base, "a secret in both");
    await push(fork, "a secret in both");
    const lone = await push(fork, "brought by the pull request");
    const access = {
      RepoDomain: env.RepoDomain,
      token: await testSeal({
        iss: "auth",
        key: TEST_KEYS.authPrivate,
        sub: person(OWNER),
      }),
    };
    const note = (pull: number | null) =>
      inside(base, (context) => {
        context.storage.transactionSync(() => {
          LfsBorrow.note(
            context.sql,
            { named: [secret, lone].map((f) => [f.oid, f.bytes] as const) },
            { repoId: fork.repoId, pull },
          );
        });
      });
    const stands = async () =>
      said(await download(base, READER, [secret, lone]));
    // One pull request open before it's removed, another after.
    await note(7);
    await later(base, 0);
    expect(await stands()).toEqual(["here", "here"]);
    await LfsClient.remove(access, base.repoId, secret.oid, true);
    await later(base, 0);
    await note(8);
    await later(base, 0);
    expect(await stands()).toEqual(["missing", "here"]);
    for (const pull of [7, 8]) {
      await inside(base, (context) => {
        context.storage.transactionSync(() => {
          LfsBorrow.merged(context.sql, pull);
        });
      });
      await later(base, 0);
    }
    await inside(base, ({ sql }) => LfsBorrow.follow(sql, fork.repoId));
    await later(base, 0);
    expect(await stands()).toEqual(["missing", "here"]);
    expect(await stored(base)).toBe(lone.bytes);
    // Sent by somebody who may push, it's here again, and forks may have it.
    await push(base, "a secret in both");
    expect(await stands()).toEqual(["here", "here"]);
    const newer = await repo();
    await inNetwork(base, newer);
    await inside(newer, ({ sql }) => LfsBorrow.follow(sql, base.repoId));
    await later(newer, 0);
    expect(said(await download(newer, READER, [secret]))).toEqual(["here"]);
  });

  it("refuses whoever git would, in git's words", async () => {
    const open = await repo();
    const closed = await repo("private");
    const file = await push(open, "shared");
    const secret = await push(closed, "secret");
    // Sending is a push's: a reader is refused, and a stranger is asked who they are.
    expect(said(await upload(open, READER, [file]))).toBe("forbidden");
    expect(said(await upload(open, STRANGER, [file]))).toBe("forbidden");
    expect(said(await upload(open, null, [file]))).toBe("auth");
    // A private repository reads as one that isn't there.
    expect(said(await download(closed, STRANGER, [secret]))).toBe("not-found");
    expect(said(await download(closed, null, [secret]))).toBe("auth");
    expect(
      (await LfsClient.read(
        await as(STRANGER, "fetch"),
        closed.name,
        secret,
      )) as Refused,
    ).toMatchObject({ refused: "not-found" });
    // A fetch's claim sends nothing, whatever the batch says it is.
    await expect(
      LfsClient.batch(await as(WRITER, "fetch"), open.name, {
        operation: "upload",
        files: [file],
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("never says that another repository holds a file", async () => {
    const closed = await repo("private");
    const open = await repo();
    const secret = await push(closed, "only in the private one");
    expect(said(await download(open, READER, [secret]))).toEqual(["missing"]);
    // Whoever has the bytes sends them, and they're stored apart.
    expect(said(await upload(open, WRITER, [secret]))).toEqual(["wanted"]);
  });

  it("serves only what R2 was seen to hold, and signs for nothing that's here", async () => {
    const w = await repo();
    const file = await fileOf("half sent");
    await upload(w, WRITER, [file]);
    expect(said(await download(w, WRITER, [file]))).toEqual(["missing"]);
    const git = await as(WRITER, "push");
    expect(await LfsClient.verify(git, w.name, file)).toMatchObject({
      here: false,
    });
    // Other bytes of the same length are refused as they're stored.
    await expect(
      LfsClient.write(git, w.name, file, stream("half SENT"), "9"),
    ).rejects.toMatchObject({ status: 400 });
    expect(await keysIn(w)).toEqual([]);

    const held = await push(w, "all sent");
    const again = await upload(w, WRITER, [held], true);
    expect(said(again)).toEqual(["here"]);
    expect(JSON.stringify(again)).not.toContain("checksum");
    await expect(
      LfsClient.write(git, w.name, held, stream("all sent"), "8"),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("signs an address in R2 for each, holding a sender to the file's bytes", async () => {
    const w = await repo();
    const held = await push(w, "stored");
    const file = await fileOf("to send");
    const told = await upload(w, WRITER, [file], true);
    if (!("files" in told)) throw new Error("refused");
    const [first] = told.files;
    if (first?.is !== "wanted" || first.to === "through")
      throw new Error("not signed");
    const to = new URL(first.to.url);
    expect(to.origin).toBe("https://acct.r2.example");
    expect(to.pathname).toMatch(
      new RegExp("^/packs/lfs/r" + String(w.repoId) + "/[0-9a-f-]{36}/0$"),
    );
    expect(to.searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;host;x-amz-checksum-sha256",
    );
    expect(first.to.headers).toEqual({
      "x-amz-checksum-sha256": btoa(
        String.fromCharCode(
          ...new Uint8Array(
            await crypto.subtle.digest("SHA-256", bytesOf("to send")),
          ),
        ),
      ),
    });
    const got = await download(w, READER, [held], true);
    if (!("files" in got)) throw new Error("refused");
    const [here] = got.files;
    if (here?.is !== "here" || here.from === "through")
      throw new Error("not signed");
    expect(new URL(here.from.url).searchParams.get("X-Amz-Expires")).toBe(
      "900",
    );
  });

  it("counts a file asked for twice once, at one place, and none of a batch there's no room for", async () => {
    const w = await repo();
    const [a, b] = [await fileOf("one"), await fileOf("another")];
    await upload(w, WRITER, [a, a]);
    const first = await inside(w, ({ sql }) => LfsSql.select(sql, a.oid)?.key);
    await upload(w, OWNER, [a, b]);
    expect(w.reserved).toEqual([a.bytes, b.bytes]);
    expect(await inside(w, ({ sql }) => LfsSql.select(sql, a.oid)?.key)).toBe(
      first,
    );
    expect(await stored(w)).toBe(a.bytes + b.bytes);

    w.full = true;
    const c = await fileOf("no room");
    expect(said(await upload(w, WRITER, [c]))).toBe("storage is full");
    expect(await inside(w, ({ sql }) => LfsSql.select(sql, c.oid))).toBe(
      undefined,
    );
    expect(await stored(w)).toBe(a.bytes + b.bytes);
    // The total summed from the rows is the running one.
    expect(await inside(w, ({ sql }) => StoredSql.recount(sql).bytes)).toBe(
      a.bytes + b.bytes,
    );
  });

  it("names a file that's too large, or whose size is wrong, and takes the rest", async () => {
    const w = await repo();
    const held = await push(w, "nine byte");
    const large = { oid: "a".repeat(64), bytes: 6_000_000_000 };
    const fine = await fileOf("fine");
    expect(
      said(await upload(w, WRITER, [large, { ...held, bytes: 1 }, fine])),
    ).toEqual(["too-large", "other-size", "wanted"]);
    expect(w.reserved.at(-1)).toBe(fine.bytes);
    const many = Array.from({ length: MAX_BATCH + 1 }, () => fine);
    await expect(upload(w, WRITER, many)).rejects.toMatchObject({
      status: 413,
    });
  });

  it("looks once more for a file nobody verified, and lets go of one that never came", async () => {
    const w = await repo();
    const [sent, lost] = [await fileOf("sent"), await fileOf("lost")];
    await upload(w, WRITER, [sent, lost]);
    await LfsClient.write(
      await as(WRITER, "push"),
      w.name,
      sent,
      stream("sent"),
      "4",
    );
    // Not before its day is over.
    await later(w, EXPECTED_MS - 60_000);
    expect(await stored(w)).toBe(sent.bytes + lost.bytes);
    await later(w, 120_000);
    expect(said(await download(w, READER, [sent, lost]))).toEqual([
      "here",
      "missing",
    ]);
    expect(await stored(w)).toBe(sent.bytes);
    expect(await keysIn(w)).toHaveLength(1);
  });

  it("deletes everything with the repository", async () => {
    const w = await repo();
    await push(w, "first");
    await push(w, "second");
    expect(await keysIn(w)).toHaveLength(2);
    // One whose row was lost, as in a repository taken back to before it came.
    const stray = "lfs/r" + String(w.repoId) + "/stray/0";
    await env.packs.put(stray, "nobody's");
    // Let go of, and kept while an address signed to send one may still work.
    expect(await inside(w, LfsActor.purgeStep)).toBe(0);
    expect(await inside(w, LfsActor.purgeStep)).toBeGreaterThan(
      EXPECTED_MS - 60_000,
    );
    expect(await keysIn(w)).toHaveLength(3);
    await later(w, EXPECTED_MS);
    expect(await keysIn(w)).toEqual([stray]);
    await purge(w);
    expect(await keysIn(w)).toEqual([]);
    expect(await stored(w)).toBe(0);
  });

  it("keeps a file a fork still names, and deletes it with the last that does", async () => {
    const original = await repo();
    const fork = await repo();
    const file = await push(original, "shared by a fork");
    await inNetwork(original, original);
    await inNetwork(original, fork);
    await inside(fork, ({ sql }) => LfsBorrow.follow(sql, original.repoId));
    await later(fork, 0);
    expect(await stored(fork)).toBe(0);

    await inside(original, LfsActor.purgeStep);
    await later(original, EXPECTED_MS);
    await purge(original);
    // The original is gone; its fork still reads the file, which never counted there.
    const got = await LfsClient.read(
      await as(READER, "fetch"),
      fork.name,
      file,
    );
    if ("refused" in got) throw new Error(got.message);
    expect(await new Response(got.body).text()).toBe("shared by a fork");

    await inside(fork, LfsActor.purgeStep);
    await later(fork, EXPECTED_MS);
    await purge(fork);
    expect(await keysIn(original)).toEqual([]);
    expect(await stored(fork)).toBe(0);
  });

  it("gives a fork every file its parent has, and later only those that came since", async () => {
    const [parent, fork] = [await repo(), await repo()];
    await inNetwork(parent, parent);
    await inNetwork(parent, fork);
    const old = await push(parent, "there before the fork");
    const both = await push(fork, "sent to both");
    await push(parent, "sent to both");
    const follow = async (): Promise<void> => {
      await inside(fork, ({ sql }) => LfsBorrow.follow(sql, parent.repoId));
      await later(fork, 0);
    };
    await follow();
    expect(said(await download(fork, READER, [old, both]))).toEqual([
      "here",
      "here",
    ]);
    // What it took counts at its parent, and what it was sent itself counts here.
    expect(await stored(fork)).toBe(both.bytes);
    const since = await push(parent, "came later");
    expect(said(await download(fork, READER, [since]))).toEqual(["missing"]);
    await follow();
    expect(said(await download(fork, READER, [since]))).toEqual(["here"]);
    // Let go of there, a file its fork has stays.
    await inside(parent, (context) => {
      const held = LfsSql.select(context.sql, old.oid);
      if (held !== undefined)
        context.storage.transactionSync(() => {
          LfsActor.letGo(context, [held], 0);
        });
    });
    await later(parent, 2 * EXPECTED_MS);
    expect(said(await download(parent, READER, [old]))).toEqual(["missing"]);
    expect(await text(fork, old)).toBe("there before the fork");
    expect(await inside(fork, ({ sql }) => recounted(sql))).toBe(both.bytes);
  });

  it("takes from a fork only what its pull request's commits name, and counts it once that's merged", async () => {
    const [base, fork] = [await repo("private"), await repo("private")];
    await inNetwork(base, base);
    await inNetwork(base, fork);
    const [named, other] = [
      await push(fork, "in the pull request"),
      await push(fork, "on another branch"),
    ];
    const here = await push(base, "in both");
    await push(fork, "in both");
    const never = await fileOf("its author never sent this");
    const wrong = { ...other, bytes: other.bytes + 1 };
    const note = (files: readonly Lfs.Asked[], pull: number | null) =>
      inside(base, (context) => {
        context.storage.transactionSync(() => {
          LfsBorrow.note(
            context.sql,
            { named: files.map((f) => [f.oid, f.bytes] as const) },
            { repoId: fork.repoId, pull },
          );
        });
      });
    await note([named, here, never, wrong], 7);
    await later(base, 0);
    expect(
      said(await download(base, READER, [named, here, never, other])),
    ).toEqual(["here", "here", "missing", "missing"]);
    // The base's own copy is the one it serves; a pointer with another size is no match.
    expect(
      await inside(base, ({ sql }) => LfsSql.select(sql, here.oid)?.key),
    ).toContain("lfs/r" + String(base.repoId) + "/");
    // Whoever opened it pays until it's merged, and what it lacks isn't said to be missing here.
    expect(await stored(base)).toBe(here.bytes);
    expect(await inside(base, ({ sql }) => LfsSql.countMissing(sql))).toEqual({
      files: 0,
      bytes: 0,
      more: false,
    });

    await inside(base, (context) => {
      context.storage.transactionSync(() => {
        LfsBorrow.merged(context.sql, 7);
      });
    });
    await later(base, 0);
    expect(await stored(base)).toBe(here.bytes + named.bytes);
    expect(await inside(base, ({ sql }) => recounted(sql))).toBe(
      here.bytes + named.bytes,
    );
    expect(
      await inside(base, ({ sql }) => LfsSql.countMissing(sql).files),
    ).toBe(2);

    // Its author sends the file after all, and the next copy asks again.
    await push(fork, "its author never sent this");
    await inside(base, ({ sql }) =>
      LfsBorrow.note(sql, undefined, { repoId: fork.repoId, pull: null }),
    );
    await later(base, 0);
    expect(said(await download(base, READER, [never]))).toEqual(["here"]);

    // The fork deleted for good, the base keeps what it took.
    await inside(fork, LfsActor.purgeStep);
    await later(fork, EXPECTED_MS);
    await purge(fork);
    expect(await text(base, named)).toBe("in the pull request");
    await inside(base, LfsActor.purgeStep);
    await later(base, EXPECTED_MS);
    await purge(base);
    expect(await keysIn(fork)).toEqual([]);
    expect(await stored(base)).toBe(0);
  });

  it("lets no other pull request change where a missing file is asked for, or what counts", async () => {
    const [base, one, two] = [await repo(), await repo(), await repo()];
    for (const w of [base, one, two]) await inNetwork(base, w);
    const file = await fileOf("named by both");
    /** A copy of pull request `pull`'s commits from `from`, naming `f`. */
    const copy = async (
      from: World,
      pull: number,
      f: Lfs.Asked,
    ): Promise<void> => {
      await inside(base, (context) => {
        context.storage.transactionSync(() => {
          LfsBorrow.note(
            context.sql,
            { named: [[f.oid, f.bytes]] },
            { repoId: from.repoId, pull },
          );
        });
      });
      await later(base, 0);
    };
    const merge = async (pull: number): Promise<void> => {
      await inside(base, (context) => {
        context.storage.transactionSync(() => {
          LfsBorrow.merged(context.sql, pull);
        });
      });
      await later(base, 0);
    };
    // The first is merged before its author sent the file; a stranger's then names it with another size.
    await copy(one, 1, file);
    await merge(1);
    await copy(two, 2, { ...file, bytes: 1 });
    await push(one, "named by both");
    await copy(one, 3, await fileOf("something else"));
    expect(said(await download(base, READER, [file]))).toEqual(["here"]);
    expect(await stored(base)).toBe(file.bytes);

    // Brought by one that's closed, and merged with another: it counts, once.
    const shared = await push(one, "brought and closed");
    await copy(one, 4, shared);
    await copy(two, 5, shared);
    expect(await stored(base)).toBe(file.bytes);
    await merge(5);
    await merge(4);
    expect(await stored(base)).toBe(file.bytes + shared.bytes);
    // And so it does when a push here names it.
    const pushed = await push(one, "brought and pushed");
    await copy(one, 6, pushed);
    await inside(base, ({ sql }) => {
      LfsBorrow.noteOwn(sql, [[pushed.oid, pushed.bytes]]);
    });
    const all = file.bytes + shared.bytes + pushed.bytes;
    expect(await stored(base)).toBe(all);
    expect(await inside(base, ({ sql }) => recounted(sql))).toBe(all);
  });

  it("asks a fork again once an upload that hid its file never came", async () => {
    const [base, fork] = [await repo(), await repo()];
    for (const w of [base, fork]) await inNetwork(base, w);
    const file = await push(fork, "begun here, whole there");
    await upload(base, WRITER, [file]);
    await inside(base, ({ sql }) => {
      LfsBorrow.note(
        sql,
        { named: [[file.oid, file.bytes]] },
        { repoId: fork.repoId, pull: 1 },
      );
    });
    await later(base, 0);
    expect(said(await download(base, READER, [file]))).toEqual(["missing"]);
    await later(base, EXPECTED_MS + 1000);
    expect(said(await download(base, READER, [file]))).toEqual(["here"]);
    expect(await stored(base)).toBe(0);
  });

  it("lends to nobody outside the network, nor to a repository more people read", async () => {
    const [secret, open, stranger] = [
      await repo("private"),
      await repo("public"),
      await repo("private"),
    ];
    await inNetwork(secret, secret);
    await inNetwork(secret, open);
    const file = await push(secret, "not for everybody");
    const ask = (from: World, w: World, networkId: number) =>
      inside(from, (context) =>
        context.ports.forks.files(secret.repoId, {
          networkId,
          borrower: {
            repoId: w.repoId,
            visibility: context.entity.visibility,
          },
          ask: { named: [file.oid] },
        }),
      );
    expect(await ask(open, open, secret.repoId)).toBe("gone");
    expect(await ask(stranger, stranger, stranger.repoId)).toBe("gone");
  });

  it("copies a template's files into a repository started from it, where there's room", async () => {
    const template = await repo("private");
    const names = ["one", "two", "three", "four", "five"];
    const files: Lfs.Asked[] = [];
    for (const name of names) files.push(await push(template, name));
    const bytes = files.reduce((sum, f) => sum + f.bytes, 0);
    const never = await fileOf("the template never had this");
    const w = await repo("private");
    await startFrom(w, template, [...files, never], READER);
    expect(said(await download(w, READER, [...files, never]))).toEqual([
      ...names.map(() => "here"),
      "missing",
    ]);
    expect(w.reserved.reduce((sum, b) => sum + b, 0)).toBe(bytes);
    expect(await stored(w)).toBe(bytes);
    // Its own copies: the template's going takes nothing with it.
    expect(await keysIn(w)).toHaveLength(names.length);
    await inside(template, LfsActor.purgeStep);
    await later(template, EXPECTED_MS);
    await purge(template);
    expect(await keysIn(template)).toEqual([]);
    expect(await text(w, files[4] ?? never)).toBe("five");
  });

  it("copies none of a template's files for someone who can't read it, or without room", async () => {
    const template = await repo("private");
    const file = await push(template, "the template's");
    for (const [by, full] of [
      [STRANGER, false],
      [READER, true],
    ] as const) {
      const w = await repo("private");
      w.full = full;
      await startFrom(w, template, [file], by);
      expect(said(await download(w, READER, [file]))).toEqual(["missing"]);
      expect(
        await inside(w, ({ sql }) => LfsSql.countMissing(sql)),
      ).toMatchObject({ files: 1 });
    }
  });

  it("borrows a full page within its declared rows", async () => {
    const [parent, fork] = [await repo(), await repo()];
    await inNetwork(parent, parent);
    await inNetwork(parent, fork);
    await inside(parent, (context) => {
      context.storage.transactionSync(() => {
        for (let i = 0; i < MAX_LENT; i++) {
          const file = {
            oid: i.toString(16).padStart(64, "0"),
            bytes: 1,
            key: `lfs/r${String(parent.repoId)}/page/${String(i)}`,
          };
          const by = { accountId: WRITER, ownerId: null };
          LfsSql.expect(context.sql, file, file.key, by, 1);
          LfsSql.markHere(context.sql, file, 1);
        }
      });
    });
    const named = Array.from(
      { length: MAX_LENT },
      (_, i) => [i.toString(16).padStart(64, "0"), 1] as const,
    );
    await inside(fork, ({ sql }) =>
      LfsBorrow.note(sql, { named }, { repoId: parent.repoId, pull: 3 }),
    );
    const step = (message: LfsActor.Message) =>
      ownRowsOf(fork.stub, () =>
        inside(fork, (context) => LfsActor.receive({ context }, message)),
      );
    const each = { read: 12, written: 9 };
    const fetched = await step({
      type: "lfs/fetch",
      from: parent.repoId,
      after: "",
    });
    console.log("LFS fetch", JSON.stringify(fetched));
    expect(fetched.read).toBeLessThanOrEqual(30 + each.read * MAX_LENT);
    expect(fetched.written).toBeLessThanOrEqual(10 + each.written * MAX_LENT);
    const merged = await step({
      type: "lfs/merged",
      pull: 3,
    });
    console.log("LFS merged", JSON.stringify(merged));
    expect(merged.read).toBeLessThanOrEqual(30 + each.read * MAX_LENT);
    expect(merged.written).toBeLessThanOrEqual(10 + each.written * MAX_LENT);
  });

  it("costs a few rows for each file of a full batch", async () => {
    const w = await repo();
    const files = Array.from({ length: MAX_BATCH }, (_, i) => ({
      oid: i.toString(16).padStart(64, "0"),
      bytes: 1,
    }));
    const rows = await ownRowsOf(w.stub, () => upload(w, WRITER, files));
    console.log("LFS batch", JSON.stringify(rows));
    expect(rows.read).toBeLessThanOrEqual(40 + 6 * MAX_BATCH);
    expect(rows.written).toBeLessThanOrEqual(12 + 3 * MAX_BATCH);
  });
});
