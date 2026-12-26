// git's fetch on repo, end to end in the Workers runtime: RepoService reads the framed head, checks
// git's claim, resolves the name, has the repository's RepoDomain plan the fetch and grant it, and
// carries the plan out against the engine's clients: here fakes that answer as
// apps/engine/test/fixtures do.
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import { sealExpiry } from "@githost/lib/claims";
import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  type ConcatRequest,
  type Granted,
  READER_BUSY,
  type UploadPackHead,
  type UploadPackResult,
} from "@githost/engine/contract";
import {
  importIssuerKeys,
  openClaims,
  packsDigest,
  type Principal,
} from "@githost/lib/claims";
import * as ForksSql from "../src/forks/forks-sql.ts";
import { readPrefixes } from "../src/git/git-fetch.ts";
import { answer } from "../src/git/git-answer.ts";
import { coverFollowed } from "../src/git/git-service.ts";
import * as GitSql from "../src/git/git-sql.ts";
import { unusedForks } from "./fixtures/forks-port.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import { readerChoices, SPILL_BYTES } from "../src/git/readers.ts";
import { HttpError } from "@githost/lib/http-error";
import { HEAD_CALLS } from "@githost/engine/flights";
import type { EnginePort } from "../src/packs/engine-port.ts";
import { frame } from "../src/packs/packs-client.ts";
import type { FetchHead } from "../src/packs/packs.ts";
import type * as PacksSql from "../src/packs/packs-sql.ts";
import * as ReclaimOps from "../src/packs/reclaim-ops.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { type Listed, listPack } from "./fixtures/packs.ts";
import { rowsIn } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

/** Whatever packs the fixture lists: what a check is made against, beside the ids it names. */
const ANY_KEYS: unknown = expect.any(Array);

const BASE = "1".repeat(40);
const MAIN = "2".repeat(40);
const TAG = "5".repeat(40);
const TAGGED = "6".repeat(40);
const KEPT = "7".repeat(40);

const OWNER: Principal = {
  kind: "user",
  id: 11,
  login: "acme",
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function stub(repoId: number): DurableObjectStub<RepoDomain> {
  return env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
}

/** A repository in the directory and its RepoDomain, with refs, stored packs and a forget list. */
async function repository(
  repoId: number,
  name: string,
  visibility: Repo.Visibility,
  refs: readonly (readonly [string, string, string | null])[],
  packs: readonly Listed[],
  forget: readonly string[] = [],
): Promise<void> {
  await addRepo(env.directory, { ownerId: 11, owner: "acme", repoId, name });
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
      name,
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  await runInDurableObject(
    stub(repoId),
    (_: RepoDomain, state: DurableObjectState) => {
      const sql = state.storage.sql;
      for (const [ref, oid, peeled] of refs)
        sql.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, ?)",
          ref,
          oid,
          peeled,
        );
      for (const p of packs) listPack(sql, p, 1);
      if (forget.length > 0)
        sql.exec(
          "INSERT INTO pack_work (name, due_at, cursor) VALUES ('forget', 0, ?)",
          JSON.stringify(forget),
        );
    },
  );
}

function pack(
  repoId: number,
  n: number,
  cut: PacksSql.Cut | null,
  duplicates = 0,
): Listed {
  return {
    key: `r${String(repoId)}/170000000000${String(n)}-p${String(n)}.pack`,
    objects: 10 * n,
    bytes: 1000 * n,
    duplicates,
    agent: "acme",
    cut,
    merged: null,
  };
}

/** git's service claim for a fetch, on the owner's seal or for no one. */
async function gitClaim(signedIn: boolean): Promise<string> {
  if (!signedIn)
    return testSeal({
      iss: "git",
      key: TEST_KEYS.gitPrivate,
      sub: { kind: "service", purpose: "fetch", anonymous: true },
    });
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: OWNER,
  });
  return testSeal({
    iss: "git",
    key: TEST_KEYS.gitPrivate,
    sub: { kind: "service", purpose: "fetch", on: seal },
  });
}

function fetchHead(name: string, more: Partial<FetchHead> = {}): FetchHead {
  return {
    repo: { owner: "acme", name },
    protocol: 2,
    wants: [MAIN],
    haves: [],
    shallow: [],
    deepen: null,
    deepenSince: null,
    deepenNot: [],
    filter: null,
    done: true,
    caps: ["ofs-delta"],
    ...more,
  };
}

/** The engine's calls, and fakes answering as the engine's fixtures do. */
interface EngineCalls {
  concat: ConcatRequest[];
  uploadPack: { head: UploadPackHead; request: string }[];
  /** Each reader's try, in order: which, whether it was the last choice, and the client's bytes. */
  reader: {
    reader: string;
    last: boolean;
    head: UploadPackHead;
    request: string;
  }[];
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(encoder.encode(text));
      c.close();
    },
  });
}

/** The engine's built answer, as the fixtures stream it. */
function builtAnswer(built: "stream" | "whole"): UploadPackResult {
  return built === "whole"
    ? { kind: "whole", body: streamOf("the engine's whole answer") }
    : {
        kind: "stream",
        lines: encoder.encode("000dpackfile\n"),
        pack: streamOf("PACK the engine's"),
        sideband: 2,
      };
}

/** `busy`: the readers that refuse for room, as a full reader does (engine-reader.ts). */
function fakeEngine(
  built: "stream" | "whole" = "stream",
  busy: ReadonlySet<string> = new Set(),
): {
  engine: EnginePort;
  calls: EngineCalls;
} {
  const calls: EngineCalls = { concat: [], uploadPack: [], reader: [] };
  const engine: EnginePort = {
    domain: {
      receivePack: () => Promise.reject(new Error("not a fetch")),
      importPack: () => Promise.reject(new Error("not a fetch")),
      code: () => Promise.reject(new Error("not a fetch")),
      follow: async () => "unknown" as const,
      uploadPack: async (_, head, request) => {
        calls.uploadPack.push({
          head,
          request: await new Response(request).text(),
        });
        const answer: UploadPackResult =
          built === "whole"
            ? { kind: "whole", body: streamOf("the engine's whole answer") }
            : {
                kind: "stream",
                lines: encoder.encode("000dpackfile\n"),
                pack: streamOf("PACK the engine's"),
                sideband: 2,
              };
        return { ...answer, forgotten: [] };
      },
    },
    service: {
      concat: async (_, req) => {
        calls.concat.push(req);
        return { pack: streamOf("PACK streamed"), tailBytes: 0 };
      },
    },
    reader: {
      follow: async () => "unknown" as const,
      uploadPack: async (_, reader, head, request, last) => {
        calls.reader.push({
          reader,
          last,
          head,
          request: await new Response(request).text(),
        });
        if (busy.has(reader))
          throw new HttpError({
            status: 503,
            type: READER_BUSY,
            message: "githost's readers are full; try again in a minute",
          });
        return { ...builtAnswer(built), forgotten: [] };
      },
    },
  };
  return { engine, calls };
}

/** RepoService's answer, read: its NDJSON lines, with the raw bytes after `engine` and `pack` as text. */
async function postFetch(
  claim: string,
  head: FetchHead,
  engine: EnginePort,
  request = "the client's upload-pack request",
  readers = "",
): Promise<{ status: number; lines: unknown[] }> {
  const { body } = frame(head, streamOf(request));
  const res = await handleRepoService(
    new Request("https://repo/git/fetch", {
      method: "POST",
      headers: { authorization: "Bearer " + claim },
      body: await new Response(body).arrayBuffer(),
    }),
    { ...env, ENGINE_READERS: readers },
    { engine },
  );
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (res.status !== 200)
    return { status: res.status, lines: [decoder.decode(bytes)] };
  const lines: unknown[] = [];
  let at = 0;
  while (at < bytes.length) {
    const end = bytes.indexOf(10, at);
    const line: unknown = JSON.parse(decoder.decode(bytes.subarray(at, end)));
    lines.push(line);
    at = end + 1;
    if (typeof line !== "object" || line === null) continue;
    if ("engine" in line && isEngineLine(line)) {
      lines.push(decoder.decode(bytes.subarray(at, at + line.engine.bytes)));
      at += line.engine.bytes;
    } else if ("pack" in line) {
      lines.push(decoder.decode(bytes.subarray(at)));
      at = bytes.length;
    }
  }
  return { status: res.status, lines };
}

function isEngineLine(v: object): v is { engine: { bytes: number } } {
  return (
    "engine" in v &&
    typeof v.engine === "object" &&
    v.engine !== null &&
    "bytes" in v.engine &&
    typeof v.engine.bytes === "number"
  );
}

/** The grant, opened as the engine opens it, with its digest checked against the scope. */
async function openGrant(g: Granted): Promise<unknown> {
  const keys = await importIssuerKeys(
    TEST_KEYS.principalPublic,
    TEST_KEYS.servicePublic,
  );
  const opened = await openClaims(g.grant, {
    keys,
    self: "engine",
    now: Date.now(),
  });
  expect(opened.iss).toBe("repo");
  expect(opened.claims).toMatchObject({ digest: await packsDigest(g.scope) });
  return opened.claims;
}

const NEGOTIATED = {
  stream: {
    acks: [],
    ready: true,
    shallowInfo: { shallow: [], unshallow: [] },
  },
};

beforeAll(async () => {
  await repository(
    921,
    "widgets",
    "private",
    [
      ["refs/heads/main", MAIN, null],
      ["refs/heads/base", BASE, null],
      ["refs/tags/v1", TAG, TAGGED],
    ],
    [
      pack(921, 1, { bottom: [], heads: [BASE] }),
      pack(921, 2, { bottom: [BASE], heads: [MAIN] }),
    ],
    // A live key on the reclaim list is never named: the engine would retire it.
    ["r921/1600000000000-old.pack", pack(921, 1, null).key],
  );
  await repository(
    922,
    "open",
    "public",
    [["refs/heads/main", MAIN, null]],
    [pack(922, 1, { bottom: [], heads: [MAIN] })],
  );
  // Old history set apart in a hidden pack, reached only by a kept tip.
  await repository(
    924,
    "rewritten",
    "private",
    [["refs/heads/main", MAIN, null]],
    [
      pack(924, 1, { bottom: [], heads: [MAIN] }),
      { ...pack(924, 2, null), hidden: true },
    ],
  );
  await runInDurableObject(
    stub(924),
    (_: RepoDomain, state: DurableObjectState) => {
      state.storage.sql.exec(
        "INSERT INTO kept_tips (ref, oid, peeled, at) VALUES ('refs/heads/old', ?, NULL, 1)",
        KEPT,
      );
    },
  );
  // Packs that sum past what one clone streams (flight-bounds.ts): 2 GiB and 1 GiB, of no cut.
  await repository(
    925,
    "huge",
    "private",
    [["refs/heads/main", MAIN, null]],
    [
      { ...pack(925, 1, null), bytes: 2 * 2 ** 30 },
      { ...pack(925, 2, null), bytes: 2 ** 30 },
    ],
  );
  await repository(
    923,
    "messy",
    "private",
    [["refs/heads/main", MAIN, null]],
    [pack(923, 1, null), pack(923, 2, null, 4)],
  );
});

describe("RepoService POST /git/fetch", () => {
  it("streams a clone's stored packs back to back, granted for exactly that", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets"),
      engine,
    );
    expect(got).toEqual({
      status: 200,
      lines: [NEGOTIATED, { pack: true, bytes: 2968 }, "PACK streamed"],
    });
    expect(calls.uploadPack).toEqual([]);
    const [concat] = calls.concat;
    const keys = [pack(921, 1, null).key, pack(921, 2, null).key];
    expect(concat).toMatchObject({
      packs: keys,
      objects: 30,
      scope: {
        read: ["r921"],
        keys,
        forget: ["r921/1600000000000-old.pack"],
      },
    });
    if (concat === undefined) throw new Error("no concat");
    expect(await openGrant(concat)).toMatchObject({
      kind: "packs",
      purpose: "fetch",
      for: 11,
      repo: "r921",
      write: null,
    });
  });

  it("streams only the newest pack to a client whose haves cover its bottom", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { haves: [BASE] }),
      engine,
    );
    expect(got.lines).toEqual([
      { stream: { ...NEGOTIATED.stream, acks: [BASE] } },
      { pack: true, bytes: 2000 },
      "PACK streamed",
    ]);
    expect(calls.concat.map((c) => c.packs)).toEqual([
      [pack(921, 2, null).key],
    ]);
  });

  it("answers a v0 round before done with its acknowledgments and no pack", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", {
        protocol: 0,
        haves: [BASE],
        done: false,
        caps: ["multi_ack_detailed", "side-band-64k"],
      }),
      engine,
    );
    expect(got.lines).toEqual([
      { stream: { ...NEGOTIATED.stream, acks: [BASE] } },
    ]);
    expect(calls.concat).toEqual([]);
  });

  it("has the engine build a shallow fetch, with the client's bytes and tags, its pack streamed", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { protocol: 0, deepen: 1, deepenNot: ["base"] }),
      engine,
    );
    expect(got.lines).toEqual([
      // Before the build: git's Worker answers git at once on it.
      { progress: "" },
      { engine: { bytes: 13, sideband: 2 } },
      "000dpackfile\n",
      { pack: true },
      "PACK the engine's",
    ]);
    const [call] = calls.uploadPack;
    expect(call?.request).toBe("the client's upload-pack request");
    expect(call?.head).toMatchObject({
      tags: [TAG + ":" + TAGGED],
      deepenNot: [BASE],
      protocol: 0,
    });
    // Weighed by the base alone, as a fetch is, not by the repository's every object.
    expect(call?.head.objects).toBeUndefined();
    expect(
      calls.concat,
      "the engine's pack streams through, never read back from R2",
    ).toEqual([]);
  });

  it("sends the rest of a clone of a few commits as a whole clone's packs, its history said to be whole", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", {
        haves: [MAIN],
        shallow: [MAIN],
        deepen: 0x7fffffff,
        done: false,
      }),
      engine,
    );
    expect(got.lines[0]).toEqual({
      stream: {
        acks: [MAIN],
        ready: true,
        shallowInfo: { shallow: [], unshallow: [MAIN] },
      },
    });
    expect(calls.concat.map((c) => c.packs)).toEqual([
      [pack(921, 1, null).key, pack(921, 2, null).key],
    ]);
    expect(calls.uploadPack).toEqual([]);
  });

  it("sends it from a tip its branch has moved forward from, and never from one it was moved away from", async () => {
    const OLD = "8".repeat(40);
    const moved = (replaced: number) =>
      runInDurableObject(
        stub(921),
        (_: RepoDomain, state: DurableObjectState) => {
          const sql = state.storage.sql;
          sql.exec("DELETE FROM ref_log WHERE ref = 'refs/heads/main'");
          for (const [old, next, r] of [
            ["0".repeat(40), OLD, 0],
            [OLD, MAIN, replaced],
          ] as const)
            sql.exec(
              "INSERT INTO ref_log (ref, old, new, at, act, reason, replaced) VALUES ('refs/heads/main', ?, ?, 1, 1, 'push', ?)",
              old,
              next,
              r,
            );
        },
      );
    const ask = async (more: Partial<FetchHead> = {}) => {
      const { engine, calls } = fakeEngine();
      await postFetch(
        await gitClaim(true),
        fetchHead("widgets", {
          haves: [OLD],
          shallow: [OLD],
          deepen: 0x7fffffff,
          done: false,
          ...more,
        }),
        engine,
      );
      return calls.concat.length > 0 ? "stored" : "engine";
    };
    await moved(0);
    expect(await ask()).toBe("stored");
    // A client whose commits run on past those it names, and one that wants some of the history:
    // each is sent what it lacks.
    expect(await ask({ haves: [MAIN] })).toBe("engine");
    expect(await ask({ deepen: 50 })).toBe("engine");
    expect(await ask({ filter: "blob:none" })).toBe("engine");
    // One of the commits it was cut at is behind no branch.
    expect(await ask({ haves: [OLD, KEPT], shallow: [OLD, KEPT] })).toBe(
      "engine",
    );
    await moved(1);
    expect(await ask()).toBe("engine");
    await runInDurableObject(
      stub(921),
      (_: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "DELETE FROM ref_log WHERE ref = 'refs/heads/main'",
        );
      },
    );
  });

  it("has the engine check a want no ref, kept tip or pull request is at, rather than stream packs for it", async () => {
    const OTHER = "9".repeat(40);
    for (const haves of [[], [BASE]]) {
      const { engine, calls } = fakeEngine();
      await postFetch(
        await gitClaim(true),
        fetchHead("widgets", { wants: [MAIN, OTHER], haves }),
        engine,
      );
      expect(calls.concat, "no stored pack streams for it").toEqual([]);
      const [call] = calls.uploadPack;
      // Only the id nothing here is at goes to the engine's check: MAIN is a branch's.
      expect(call?.head.readable).toEqual({
        reach: null,
        fresh: ANY_KEYS,
        ids: [OTHER],
      });
    }
    // A want that is: nothing to check, and streamed as before.
    const { engine, calls } = fakeEngine();
    await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { wants: [MAIN] }),
      engine,
    );
    expect(calls.uploadPack).toEqual([]);
  });

  it("clones a commit the default branch has moved forward from as it does its tip, and has any other checked", async () => {
    const OLD = "8".repeat(40);
    const log = (repoId: number, ref: string, replaced: number) =>
      runInDurableObject(
        stub(repoId),
        (_: RepoDomain, state: DurableObjectState) => {
          const sql = state.storage.sql;
          sql.exec("DELETE FROM ref_log WHERE new IN (?, ?)", OLD, MAIN);
          for (const [old, next, r] of [
            ["0".repeat(40), OLD, 0],
            [OLD, MAIN, replaced],
          ] as const)
            sql.exec(
              "INSERT INTO ref_log (ref, old, new, at, act, reason, replaced) VALUES (?, ?, ?, 1, 1, 'push', ?)",
              ref,
              old,
              next,
              r,
            );
        },
      );
    const ask = async (name: string, more: Partial<FetchHead> = {}) => {
      const { engine, calls } = fakeEngine();
      await postFetch(
        await gitClaim(true),
        fetchHead(name, { wants: [OLD], ...more }),
        engine,
      );
      return {
        stored: calls.concat.map((c) => c.packs),
        checked: calls.uploadPack.map((c) => c.head.readable?.ids),
        granted: calls.uploadPack.map((c) => c.head.scope.keys),
      };
    };
    const main = "refs/heads/main";
    await log(921, main, 0);
    const stored = [[pack(921, 1, null).key, pack(921, 2, null).key]];
    expect(await ask("widgets")).toEqual({ stored, checked: [], granted: [] });
    // Beside a commit nothing here is at, both are checked.
    const OTHER = "9".repeat(40);
    const both = await ask("widgets", { wants: [OLD, OTHER] });
    expect([both.stored, both.checked]).toEqual([[], [[OLD, OTHER]]]);
    // Forced away from it, or only another branch's: its log doesn't say the default branch holds it.
    await log(921, main, 1);
    expect((await ask("widgets")).checked).toEqual([[OLD]]);
    await log(921, "refs/heads/base", 0);
    expect((await ask("widgets")).checked).toEqual([[OLD]]);
    // A hidden pack holds nothing the branch reaches, so it isn't filled for it, nor in its way.
    await log(924, main, 0);
    const visible = [pack(924, 1, null).key];
    expect((await ask("rewritten")).stored).toEqual([visible]);
    const few = await ask("rewritten", { deepen: 1 });
    expect([few.checked, few.granted]).toEqual([[undefined], [visible]]);
    for (const repoId of [921, 924])
      await runInDurableObject(
        stub(repoId),
        (_: RepoDomain, state: DurableObjectState) => {
          state.storage.sql.exec(
            "DELETE FROM ref_log WHERE new IN (?, ?)",
            OLD,
            MAIN,
          );
        },
      );
  });

  it("grants the engine no hidden pack unless the wants may reach one", async () => {
    const visible = pack(924, 1, null).key;
    const hidden = pack(924, 2, null).key;
    /** The keys of the grant a shallow fetch of `wants` sends the engine. */
    const granted = async (
      wants: string[],
      shallow: string[] = [],
    ): Promise<readonly string[]> => {
      const { engine, calls } = fakeEngine();
      await postFetch(
        await gitClaim(true),
        fetchHead("rewritten", { wants, shallow, deepen: 1 }),
        engine,
      );
      const [call] = calls.uploadPack;
      if (call === undefined) throw new Error("no upload-pack");
      return call.head.scope.keys;
    };
    // A branch's tip: what the hidden pack holds is reached by no visible root, so a cold engine
    // never downloads it for this fetch.
    expect(await granted([MAIN])).toEqual([visible]);
    // A kept tip, or an id the Repo DO can't vouch for, may need what's set apart.
    expect(await granted([KEPT])).toEqual([visible, hidden]);
    expect(await granted([MAIN, "9".repeat(40)])).toEqual([visible, hidden]);
    // A shallow clone made before the rewrite deepens from a commit that's now only set apart.
    expect(await granted([MAIN], [KEPT])).toEqual([visible, hidden]);
    expect(await granted([MAIN], [MAIN])).toEqual([visible]);
    // A deletion or a forced update only takes reach away: the hidden pack stays out.
    await runInDurableObject(
      stub(924),
      (_: RepoDomain, state: DurableObjectState) => {
        ReclaimOps.noteHidden(
          state.storage.sql,
          { kept: true, moved: false },
          Date.now(),
        );
      },
    );
    expect(await granted([MAIN])).toEqual([visible]);
    // A ref moved since the scan may reach into the hidden pack (a restore): marked, it's granted.
    await runInDurableObject(
      stub(924),
      (_: RepoDomain, state: DurableObjectState) => {
        ReclaimOps.noteHidden(
          state.storage.sql,
          { kept: false, moved: true },
          Date.now(),
        );
      },
    );
    expect(await granted([MAIN])).toEqual([visible, hidden]);
  });

  it("follows a flight's parts from R2 when the engine builds one, never its bytes through a Durable Object", async () => {
    const PACK = "PACK the flight's bytes, whole";
    const trailer = [...encoder.encode(PACK).slice(PACK.length - 20)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    const hash = "a".repeat(64);
    const parts = ["PACK the", " flight's bytes,", " whole"];
    const keys = parts.map((_, n) => `flights/r921/${hash}/${String(n)}`);
    for (const [n, part] of parts.entries())
      await env.packs.put(keys[n] ?? "", part);
    const follows: number[] = [];
    const followGrants: string[] = [];
    const { engine, calls } = fakeEngine();
    const flying: EnginePort = {
      ...engine,
      domain: {
        ...engine.domain,
        uploadPack: async (_, head, request) => {
          calls.uploadPack.push({
            head,
            request: await new Response(request).text(),
          });
          return {
            kind: "flight",
            lines: encoder.encode("000dpackfile\n"),
            sideband: 2,
            flight: { hash, part0: 8, size: 16, count: 2 },
            forgotten: [],
          };
        },
        follow: async (_, head, req) => {
          expect(head.follow).toBe(true);
          expect(req.hash).toBe(hash);
          follows.push(req.from);
          followGrants.push(head.grant);
          const lines = [
            { stored: 0 },
            { stored: 1 },
            { stored: 2 },
            { done: true, total: PACK.length, trailer, parts: 3 },
          ];
          return streamOf(lines.map((l) => JSON.stringify(l) + "\n").join(""));
        },
      },
    };
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { deepen: 1 }),
      flying,
    );
    await env.packs.delete(keys);
    // When the first pack byte left: the engine's head can't say it, since the pack is followed.
    const timed = got.lines.splice(3, 1);
    expect(JSON.stringify(timed)).toMatch(
      /^\[\{"progress":"githost: first pack byte \d+\.\d s after the engine's answer\\n"\}\]$/,
    );
    expect(got.lines).toEqual([
      { progress: "" },
      { engine: { bytes: 13, sideband: 2 } },
      "000dpackfile\n",
      { pack: true },
      PACK,
    ]);
    expect(calls.uploadPack[0]?.head.follow).toBe(true);
    expect(follows).toEqual([0]);
    // The follow opens under its own grant, past the call's 10 minutes, not the
    // upload-pack's.
    const [followGrant] = followGrants;
    expect(followGrant).toBeDefined();
    expect(followGrant).not.toBe(calls.uploadPack[0]?.head.grant);
    expect(sealExpiry(followGrant ?? "") ?? 0).toBeGreaterThan(
      Date.now() + 10 * 60_000,
    );
  });

  it("tries a head cut on the way again with the same request, and says one that keeps failing as an error line", async () => {
    const { engine, calls } = fakeEngine();
    let cuts = 1;
    const cut: EnginePort = {
      ...engine,
      domain: {
        ...engine.domain,
        uploadPack: async (access, head, request) => {
          if (cuts > 0) {
            cuts--;
            calls.uploadPack.push({
              head,
              request: await new Response(request).text(),
            });
            throw new Error("Network connection lost.");
          }
          return await engine.domain.uploadPack(access, head, request);
        },
      },
    };
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { deepen: 1 }),
      cut,
    );
    expect(got.lines).toEqual([
      { progress: "" },
      { engine: { bytes: 13, sideband: 2 } },
      "000dpackfile\n",
      { pack: true },
      "PACK the engine's",
    ]);
    expect(calls.uploadPack.map((c) => c.request)).toEqual([
      "the client's upload-pack request",
      "the client's upload-pack request",
    ]);

    cuts = Infinity;
    calls.uploadPack.length = 0;
    const failed = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { deepen: 1 }),
      cut,
    );
    expect(failed.lines).toEqual([
      { progress: "" },
      { error: "githost: the pack couldn't be built just now; fetch again" },
    ]);
    expect(calls.uploadPack).toHaveLength(HEAD_CALLS);
  });

  it("passes the engine's whole answer through, bytes unframed", async () => {
    const { engine, calls } = fakeEngine("whole");
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { deepen: 1 }),
      engine,
    );
    expect(got.lines).toEqual([
      { progress: "" },
      { engine: { bytes: 0, sideband: 0 } },
      "",
      { pack: true },
      "the engine's whole answer",
    ]);
    expect(calls.concat).toEqual([]);
  });

  it("answers a deepen-not naming no ref with git's own error, and wakes no engine", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { deepenNot: ["nope"] }),
      engine,
    );
    expect(got.lines).toEqual([
      { error: "git upload-pack: deepen-not is not a ref: deepen-not nope" },
    ]);
    expect(calls.uploadPack).toEqual([]);
  });

  it("serves a public repository signed out, granted for no one", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(false),
      fetchHead("open"),
      engine,
    );
    expect(got.lines[0]).toEqual(NEGOTIATED);
    const [concat] = calls.concat;
    if (concat === undefined) throw new Error("no concat");
    expect(await openGrant(concat)).toMatchObject({ for: null, repo: "r922" });
  });

  it("refuses in one line: credentials for a signed-out reader, not-found for a missing repository", async () => {
    const { engine, calls } = fakeEngine();
    expect(
      (await postFetch(await gitClaim(false), fetchHead("widgets"), engine))
        .lines,
    ).toEqual([{ refused: "auth", message: "authentication required" }]);
    expect(
      (await postFetch(await gitClaim(true), fetchHead("nope"), engine)).lines,
    ).toEqual([{ refused: "not-found", message: "repository not found" }]);
    expect(calls).toEqual({ concat: [], uploadPack: [], reader: [] });
  });

  it("refuses a body that isn't framed as a contract error", async () => {
    const res = await handleRepoService(
      new Request("https://repo/git/fetch", {
        method: "POST",
        headers: { authorization: "Bearer " + (await gitClaim(true)) },
        body: new Uint8Array([0, 0, 0, 40, 123]),
      }),
      env,
      { engine: fakeEngine().engine },
    );
    expect(res.status).toBe(400);
  });
});

describe("RepoService POST /git/fetch, with readers (design/engine-reads.md)", () => {
  const shallow = (): FetchHead => fetchHead("widgets", { deepen: 1 });
  const pack = [
    { progress: "" },
    { engine: { bytes: 13, sideband: 2 } },
    "000dpackfile\n",
    { pack: true },
    "PACK the engine's",
  ];

  it("has the repository's first reader build it, not its EngineDomain", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      shallow(),
      engine,
      undefined,
      "4",
    );
    expect(got.lines).toEqual(pack);
    expect(calls.uploadPack, "the writer builds nothing").toEqual([]);
    const [first] = readerChoices("r921", 4);
    expect(calls.reader.map((c) => [c.reader, c.last, c.request])).toEqual([
      [first, false, "the client's upload-pack request"],
    ]);
    expect(
      calls.reader[0]?.head.objects,
      "the last commit alone: what its tree holds, however long the history",
    ).toBeUndefined();
  });

  it("weighs a clone of a long history by the repository's objects", async () => {
    for (const deep of [
      { deepen: 101 },
      { deepen: 2_147_483_647 },
      { deepenSince: 1 },
      { filter: "blob:none" },
    ]) {
      const { engine, calls } = fakeEngine();
      await postFetch(
        await gitClaim(true),
        fetchHead("widgets", deep),
        engine,
        undefined,
        "4",
      );
      expect(calls.reader).toHaveLength(1);
      expect(
        calls.reader[0]?.head.objects,
        JSON.stringify(deep),
      ).toBeGreaterThan(0);
    }
  });

  it("weighs a fetch with haves by the base alone: its walk is the fetch's, not the repository's", async () => {
    const { engine, calls } = fakeEngine();
    await postFetch(
      await gitClaim(true),
      fetchHead("widgets", { deepen: 1, haves: [BASE] }),
      engine,
      undefined,
      "4",
    );
    expect(calls.reader).toHaveLength(1);
    expect(calls.reader[0]?.head.objects).toBeUndefined();
  });

  it("tries the second choice once, as the last, when the first is busy, with the same request", async () => {
    const [first, second] = readerChoices("r921", 4);
    const { engine, calls } = fakeEngine("stream", new Set([first ?? ""]));
    const got = await postFetch(
      await gitClaim(true),
      shallow(),
      engine,
      undefined,
      "4",
    );
    expect(got.lines).toEqual(pack);
    expect(calls.reader.map((c) => [c.reader, c.last, c.request])).toEqual([
      [first, false, "the client's upload-pack request"],
      [second, true, "the client's upload-pack request"],
    ]);
  });

  it("tells git the readers are full in an ERR line when the last choice is busy too, and tries no third", async () => {
    const [first, second] = readerChoices("r921", 4);
    const { engine, calls } = fakeEngine(
      "stream",
      new Set([first ?? "", second ?? ""]),
    );
    const got = await postFetch(
      await gitClaim(true),
      shallow(),
      engine,
      undefined,
      "4",
    );
    expect(got.lines).toEqual([
      { progress: "" },
      { error: "githost: githost's readers are full; try again in a minute" },
    ]);
    expect(calls.reader).toHaveLength(2);
    expect(calls.uploadPack).toEqual([]);
  });

  it("sends a request too large to keep once, as the last choice, whole", async () => {
    const big = "x".repeat(SPILL_BYTES + 10);
    const { engine, calls } = fakeEngine();
    await postFetch(await gitClaim(true), shallow(), engine, big, "4");
    expect(calls.reader.map((c) => [c.last, c.request.length])).toEqual([
      [true, big.length],
    ]);
  });

  it("sends a whole clone whose packs sum to many GiB to the engine: no plan-time refusal by size", async () => {
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("huge", { done: false }),
      engine,
    );
    expect(got.lines).not.toContainEqual(
      expect.objectContaining({ error: expect.any(String) as unknown }),
    );
    expect(calls.uploadPack).toHaveLength(1);
  });

  it("goes to the repository's EngineDomain when there are no readers", async () => {
    for (const readers of ["", "0", "none"]) {
      const { engine, calls } = fakeEngine();
      await postFetch(
        await gitClaim(true),
        shallow(),
        engine,
        undefined,
        readers,
      );
      expect(calls.reader).toEqual([]);
      expect(calls.uploadPack).toHaveLength(1);
    }
  });

  it("streams stored packs as before: readers build only what needs a build", async () => {
    const { engine, calls } = fakeEngine();
    await postFetch(
      await gitClaim(true),
      fetchHead("widgets"),
      engine,
      undefined,
      "4",
    );
    expect(calls.reader).toEqual([]);
    expect(calls.concat).toHaveLength(1);
  });
});

describe("a fork pull's head on its base", () => {
  const FORK = 5555;
  const FORK_PACK = "r5555/f1.pack";
  const forked = (n: number): string => (0xa0 + n).toString(16).repeat(20);

  /** Pulls 1..count from the fork, each at its own head; the last one's head repository deleted. */
  async function based(
    repoId: number,
    count: number,
  ): Promise<{ loans: number[] }> {
    await repository(
      repoId,
      "based" + String(repoId),
      "private",
      [["refs/heads/main", MAIN, null]],
      [pack(repoId, 1, { bottom: [], heads: [MAIN] })],
    );
    const loans: number[] = [];
    await runInDurableObject(
      stub(repoId),
      (instance: RepoDomain, state: DurableObjectState) => {
        const sql = state.storage.sql;
        ForksSql.setNetwork(sql, repoId);
        instance.ports = {
          ...instance.portsOf(reads(env.directory)),
          forks: {
            ...unusedForks,
            lend: (head) => {
              loans.push(head);
              return Promise.resolve({ keys: [FORK_PACK] });
            },
          },
        };
        instance.context = undefined;
        instance.initContext(reads(env.directory));
        state.storage.transactionSync(() => {
          for (let i = 1; i <= count; i++) {
            const n = IssuesSql.allocateNumber(sql, "pull", 1);
            IssuesSql.insert(sql, {
              repoId,
              number: n,
              title: "From a fork",
              body: "",
              author: { accountId: 11, ownerId: null },
              isPull: true,
              authorRelation: "owner",
              act: null,
              milestone: null,
              createdAt: 1,
            });
            PullsSql.insert(sql, {
              number: n,
              head: { ref: "refs/heads/fix", oid: forked(n), repoId: FORK },
              base: { ref: "refs/heads/main", oid: MAIN, repoId },
              draft: false,
              maintainerCanModify: true,
              waitingOn: { kind: "reviewers", accounts: [] },
              topic: null,
              act: Acts.nobody,
            });
          }
          sql.exec("UPDATE pulls SET head_gone_at = 1 WHERE number = ?", count);
        });
      },
    );
    return { loans };
  }

  it("is advertised to a fetch while its head repository lends it, and never to a push", async () => {
    await based(931, 2);
    const names = await runInDurableObject(
      stub(931),
      (_: RepoDomain, state: DurableObjectState) =>
        [true, false].map((forks) =>
          GitSql.selectAdvertised(
            state.storage.sql,
            931,
            undefined,
            false,
            forks,
          ).map((r) => r.name + " " + r.oid),
        ),
    );
    expect(names).toEqual([
      ["refs/heads/main " + MAIN, "refs/pull/1/head " + forked(1)],
      ["refs/heads/main " + MAIN],
    ]);
  });

  it("costs a fetch that names a branch, or one pull request, the same however many pull requests there are", async () => {
    const asked = async (
      repoId: number,
      count: number,
      prefixes: readonly string[],
    ): Promise<{ names: string[]; read: number }> => {
      await based(repoId, count);
      return runInDurableObject(
        stub(repoId),
        async (_: RepoDomain, state: DurableObjectState) => {
          const { sql } = state.storage;
          let names: string[] = [];
          const { read } = await rowsIn(sql, () => {
            names = GitSql.selectAdvertised(
              sql,
              repoId,
              prefixes,
              false,
              true,
            ).map((r) => r.name);
            return Promise.resolve();
          });
          return { names, read };
        },
      );
    };
    const main = ["main", "refs/main", "refs/tags/main", "refs/heads/main"];
    const few = await asked(941, 3, main);
    expect(few.names).toEqual(["refs/heads/main"]);
    expect(await asked(942, 60, main)).toEqual(few);
    const one = await asked(943, 3, ["refs/pull/2/head"]);
    expect(one.names).toEqual(["refs/pull/2/head"]);
    expect(await asked(944, 60, ["refs/pull/2/head"])).toEqual(one);
    // A prefix that ends within a number names every one that starts with it.
    expect((await asked(945, 12, ["refs/pull/1"])).names).toEqual([
      "refs/pull/1/head",
      "refs/pull/10/head",
      "refs/pull/11/head",
    ]);
  });

  it("is fetched with its head's packs lent for the call, other wants still checked", async () => {
    const { loans } = await based(932, 2);
    const OTHER = "9".repeat(40);
    const { engine, calls } = fakeEngine();
    await postFetch(
      await gitClaim(true),
      fetchHead("based932", { wants: [forked(1), OTHER] }),
      engine,
    );
    expect(loans).toEqual([FORK]);
    expect(
      calls.concat,
      "this repository's packs lack the fork's commit",
    ).toEqual([]);
    const [call] = calls.uploadPack;
    expect(call?.head.scope.keys).toEqual([pack(932, 1, null).key, FORK_PACK]);
    expect(call?.head.readable).toEqual({
      reach: null,
      fresh: ANY_KEYS,
      ids: [OTHER],
    });
  });

  it("refuses, in git's ERR line, a fetch of more fork heads than it borrows at once", async () => {
    const { loans } = await based(933, 10);
    const { engine, calls } = fakeEngine();
    const got = await postFetch(
      await gitClaim(true),
      fetchHead("based933", {
        wants: Array.from({ length: 9 }, (_, i) => forked(i + 1)),
      }),
      engine,
    );
    expect(got.lines).toEqual([
      {
        error:
          "githost: a fetch borrows the heads of at most 8 pull requests from forks; fetch fewer refs/pull/*/head at a time",
      },
    ]);
    expect(loans).toEqual([]);
    expect(calls.uploadPack).toEqual([]);
  });
});

describe("readPrefixes", () => {
  it("reads each prefix the live keys sit under, a fork's ancestors first, then its own, once each", () => {
    expect(
      readPrefixes(
        ["r3/1-a.pack", "r5/2-b.pack", "r3/3-c.pack", "r9/4-d.pack"],
        "r9",
      ),
    ).toEqual(["r3", "r5", "r9"]);
    expect(readPrefixes([], "r9")).toEqual(["r9"]);
  });
});

describe("whether a followed clone's reader may still read", () => {
  /** Whom the follow of `claim`'s clone reads for, as RepoDomain plans it; the owner's of `widgets`. */
  async function plannedReader(
    repoId = 921,
    name = "widgets",
    claim?: string,
  ): Promise<Acts.Def> {
    const res = await stub(repoId).fetch("https://repo/git/fetch", {
      method: "POST",
      headers: {
        authorization: "Bearer " + (claim ?? (await gitClaim(true))),
        "content-type": "application/json",
      },
      body: JSON.stringify(fetchHead(name, { deepen: 1 })),
    });
    const plan: unknown = await res.json();
    const reader = Acts.parse(
      Reflect.get(Object(Reflect.get(Object(plan), "follow")), "reader"),
    );
    if (reader === undefined) throw new Error("the plan names no reader");
    return reader;
  }

  const ask = async (claim: string, reader: Acts.Def, repoId = 921) => {
    const res = await stub(repoId).fetch("https://repo/git/still-reads", {
      method: "POST",
      headers: {
        authorization: "Bearer " + claim,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reader }),
    });
    return { status: res.status, body: await res.json<unknown>() };
  };

  const ownClaim = (): Promise<string> =>
    testSeal({
      iss: "repo",
      key: TEST_KEYS.repoPrivate,
      sub: { kind: "service", purpose: "git-follow", anonymous: true },
    });

  it("lets a visitor's clone of a public repository go on, until it's made private", async () => {
    await repository(
      926,
      "shown",
      "public",
      [["refs/heads/main", MAIN, null]],
      [pack(926, 1, { bottom: [], heads: [MAIN] })],
    );
    // The owner's token that names another repository reads this one as a visitor does.
    const narrow = await testSeal({
      iss: "git",
      key: TEST_KEYS.gitPrivate,
      sub: {
        kind: "service",
        purpose: "fetch",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: {
            ...OWNER,
            credential: { kind: "token", id: "tok1", expiresAt: null },
            token: {
              id: "tok1",
              scopes: { contents: "read" },
              repos: [921],
              refs: null,
              paths: null,
              expiresAt: null,
              agentsOrg: null,
            },
          },
        }),
      },
    });
    const visitors = [
      await plannedReader(926, "shown", await gitClaim(false)),
      await plannedReader(926, "shown", narrow),
    ];
    const asked = async (): Promise<unknown[]> => {
      const own = await ownClaim();
      const said: unknown[] = [];
      for (const v of visitors) said.push((await ask(own, v, 926)).body);
      return said;
    };
    expect(await asked()).toEqual([{ reads: true }, { reads: true }]);
    const seal = await testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: OWNER,
    });
    const edited = await stub(926).fetch("https://repo/", {
      method: "PATCH",
      headers: {
        authorization: "Bearer " + seal,
        "content-type": "application/json",
      },
      body: JSON.stringify({ visibility: "private" }),
    });
    expect(edited.status).toBe(200);
    expect(await asked()).toEqual([{ reads: false }, { reads: false }]);
  });

  it("is asked by RepoService alone, of the account as it stands now", async () => {
    const owner = await plannedReader();
    expect(owner.accountId).toBe(OWNER.id);
    const own = await ownClaim();
    expect(await ask(own, owner)).toEqual({
      status: 200,
      body: { reads: true },
    });
    for (const gone of [
      { ...owner, accountId: 12, login: "gone" },
      Acts.nobody,
    ])
      expect(await ask(own, gone)).toEqual({
        status: 200,
        body: { reads: false },
      });
    expect((await ask(await gitClaim(true), owner)).status).toBe(403);
  });

  it("ends a long clone's follow once they may not", async () => {
    const owner = await plannedReader();
    const followed = async (reader: Acts.Def): Promise<string> => {
      // The follow's first look at the clock is its start; every later one is 11 minutes on.
      const start = Date.now();
      const clock = vi
        .spyOn(Date, "now")
        .mockReturnValueOnce(start)
        .mockReturnValueOnce(start)
        .mockReturnValue(start + 11 * 60_000);
      onTestFinished(() => {
        clock.mockRestore();
      });
      const { engine } = fakeEngine();
      const piped = coverFollowed(env, engine.domain, "r921", {
        reader,
        prefix: "r921/cover-1700000000000-00000000-0000-4000-8000-000000000000",
        plan: { hash: "d".repeat(64), part0: 8, size: 16, count: 2 },
        head: {
          grant: "unused",
          scope: { read: [], keys: [], forget: [] },
          tags: [],
          deepenNot: [],
          protocol: 2,
          bytes: 0,
        },
      });
      const out = answer([piped]);
      const ended = await out.arrayBuffer().then(
        () => "whole",
        (e: unknown) => String(e),
      );
      clock.mockRestore();
      return ended;
    };
    expect(await followed({ ...owner, accountId: 12, login: "gone" })).toMatch(
      /can no longer be read/,
    );
    expect(await followed(owner)).toMatch(/never knew/);
  });
});
