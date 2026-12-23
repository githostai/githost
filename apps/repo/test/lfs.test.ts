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
import * as LfsActor from "../src/lfs/lfs-actor.ts";
import * as LfsClient from "../src/lfs/lfs-client.ts";
import * as LfsSql from "../src/lfs/lfs-sql.ts";
import type * as Lfs from "../src/lfs/lfs.ts";
import { EXPECTED_MS, MAX_BATCH } from "../src/lfs/lfs.ts";
import * as ForksSql from "../src/forks/forks-sql.ts";
import * as NetworkClient from "../src/network/network-client.ts";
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

const person = (id: number): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token: null,
  grantVersion: null,
  credential: { kind: "signed-in" },
  session: null,
});

/** The git Worker's way to RepoService for `who` (null: signed out). `r2`: with keys to sign for R2. */
async function as(
  who: number | null,
  purpose: "fetch" | "push",
  r2 = false,
): Promise<GitAccess> {
  const claim = await testSeal({
    iss: "git",
    key: TEST_KEYS.gitPrivate,
    sub:
      who === null
        ? { kind: "service", purpose, anonymous: true }
        : {
            kind: "service",
            purpose,
            on: await testSeal({
              iss: "auth",
              key: TEST_KEYS.authPrivate,
              sub: person(who),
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

describe("files kept in Git LFS", () => {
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
    const networkId = original.repoId;
    const held = await inside(original, ({ sql }) => {
      ForksSql.setNetwork(sql, networkId);
      return LfsSql.select(sql, file.oid);
    });
    if (held === undefined) throw new Error("not held");
    await NetworkClient.borrow(
      {
        NetworkDomain: env.NetworkDomain,
        token: await testSeal({
          iss: "repo",
          key: TEST_KEYS.repoPrivate,
          sub: { kind: "service", purpose: "network", anonymous: true },
        }),
      },
      networkId,
      { holder: fork.repoId, keys: [held.key] },
    );
    await inside(fork, ({ sql }) => {
      ForksSql.setNetwork(sql, networkId);
      LfsSql.expect(sql, held, held.key, held.uploader, held.at);
      LfsSql.markHere(sql, held, held.at);
    });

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
