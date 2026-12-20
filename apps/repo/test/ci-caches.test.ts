// The dependency cache: what a job keeps, and what may be kept.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type * as Ci from "../src/ci/ci.ts";
import { forwardCache } from "../src/ci/ci-service-client.ts";
import { runInDurableObject } from "cloudflare:test";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { rowsOf } from "./rows-of.ts";
import * as CiCachesOps from "../src/ci/ci-caches-ops.ts";
import { CI_ROUTES } from "../src/ci/ci-routes.ts";
import { handleRepoService } from "../src/service.ts";
import {
  personSeal,
  registered,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";

describe("the dependency cache", () => {
  const V = "c".repeat(64);
  /** sha256 of "hello". */
  const HELLO =
    "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

  it("reserves against the plan, uploads through RepoService, restores by key or prefix, and deletes", async () => {
    const w = await world();
    const r = await registered(w);
    const base = "https://repo/ci/" + String(w.repoId) + r.path + "/caches";
    const door = (
      path: string,
      method: string,
      body?: string,
      headers: Record<string, string> = {},
    ) =>
      handleRepoService(
        new Request(base + path, {
          method,
          headers: { authorization: "Bearer " + r.seal, ...headers },
          ...(body === undefined ? {} : { body }),
        }),
        env,
        {},
      );
    const made = await door(
      "",
      "POST",
      JSON.stringify({ key: "npm-linux-1", version: V, size: 5 }),
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const up = await made.json<{ cacheId: number; uploadId: string }>();
    expect(w.reserves).toEqual([
      { repoId: w.repoId, bytes: 5, use: "cache-entry" },
    ]);
    // A part outside the reservation is refused; the one part is taken.
    const put = (n: number, body: string) =>
      door("/" + String(up.cacheId) + "/parts/" + String(n), "PUT", body, {
        "x-githost-upload-id": up.uploadId,
        "content-length": String(body.length),
      });
    expect((await put(2, "hello")).status).toBe(413);
    const part = await put(1, "hello");
    expect(part.status, await part.clone().text()).toBe(200);
    const { etag } = await part.json<{ etag: string }>();
    const done = await door(
      "/" + String(up.cacheId) + "/complete",
      "POST",
      JSON.stringify({
        uploadId: up.uploadId,
        parts: [{ partNumber: 1, etag, size: 5, sha256: HELLO }],
      }),
    );
    expect(done.status, await done.clone().text()).toBe(200);
    // Restored by a restore key's prefix, then read whole.
    const found = await door(
      "/lookup",
      "POST",
      JSON.stringify({ keys: ["npm-other", "npm-linux-"], version: V }),
    );
    expect(await found.json()).toMatchObject({
      hit: {
        id: up.cacheId,
        key: "npm-linux-1",
        exact: false,
        size: 5,
        parts: [{ size: 5, sha256: HELLO }],
      },
    });
    const got = await door("/" + String(up.cacheId), "GET");
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("hello");
    // Or a part of it, to its end at most, as api passes the ask on.
    const range = (bytes: string) =>
      forwardCache(
        {
          RepoService: {
            fetch: (url, init) =>
              handleRepoService(new Request(url, init), env, {}),
          },
          token: r.seal,
        },
        w.repoId,
        Number(r.path.split("/").at(-1)),
        [String(up.cacheId)],
        {
          method: "GET",
          headers: new Headers({ range: bytes }),
          body: null,
        },
      );
    for (const [asked, has, of] of [
      ["bytes=1-3", "ell", "bytes 1-3/5"],
      ["bytes=3-99", "lo", "bytes 3-4/5"],
    ] as const) {
      const some = await range(asked);
      expect(some.status).toBe(206);
      expect(some.headers.get("content-range")).toBe(of);
      expect(some.headers.get("content-length")).toBe(String(has.length));
      expect(await some.text()).toBe(has);
    }
    for (const asked of ["bytes=5-9", "bytes=3-1", "bytes=-2", "lines=0-1"]) {
      const none = await range(asked);
      expect(none.status, asked).toBe(416);
      expect(none.headers.get("content-range")).toBe("bytes */5");
    }
    // GitHub's side: listed, measured, deleted by key.
    const seal = "Bearer " + (await personSeal());
    const call = (path: string, method = "GET", body?: unknown) =>
      w.stub.fetch("https://repo" + path, {
        method,
        headers: { authorization: seal },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    expect(await (await call("/ci/caches")).json()).toMatchObject({
      totalCount: 1,
      caches: [{ id: up.cacheId, ref: "refs/heads/main", sizeInBytes: 5 }],
    });
    expect(await (await call("/ci/caches/usage")).json()).toEqual({
      activeCachesSizeInBytes: 5,
      activeCachesCount: 1,
    });
    const policy = await call("/ci/caches/policy", "PUT", { bytes: 8 });
    expect(await policy.json()).toEqual({ maxBytes: 8 });
    const del = await call("/ci/caches?key=npm-linux-1", "DELETE");
    expect(await del.json()).toMatchObject({ remaining: 0 });
    expect(await (await call("/ci/caches")).json()).toMatchObject({
      totalCount: 0,
    });
    expect(
      (
        await door(
          "/lookup",
          "POST",
          JSON.stringify({ keys: ["npm-linux-1"], version: V }),
        )
      ).status,
    ).toBe(200);
  });

  it("keeps what an entry's parts hash to when every part says, and refuses a list that can't be right", async () => {
    const w = await world();
    const r = await registered(w);
    const repo = (path: string, body: unknown) =>
      w.stub.fetch("https://repo/ci" + r.path + "/caches" + path, {
        method: "POST",
        headers: { authorization: "Bearer " + r.seal },
        body: JSON.stringify(body),
      });
    const complete = async (key: string, parts?: unknown) => {
      const made = await repo("", { key, version: V, size: 5 });
      expect(made.status, await made.clone().text()).toBe(201);
      const path =
        "/" + String((await made.json<{ cacheId: number }>()).cacheId);
      const uploadId = "u" + key;
      expect((await repo(path + "/upload", { uploadId })).status).toBe(200);
      return repo(path + "/complete", {
        uploadId,
        size: 5,
        ...(parts === undefined ? {} : { parts }),
      });
    };
    const hit = async (key: string) =>
      (
        await (
          await repo("/lookup", { keys: [key], version: V })
        ).json<Ci.CacheLookup>()
      ).hit;
    const two = [
      { size: 3, sha256: "a".repeat(64) },
      { size: 2, sha256: "b".repeat(64) },
    ];
    expect((await complete("both", two)).status).toBe(200);
    expect((await hit("both"))?.parts).toEqual(two);
    // Saved without them: found, with none.
    expect((await complete("none")).status).toBe(200);
    expect((await hit("none"))?.parts).toEqual([]);
    // They add up to what was reserved, or the entry isn't kept.
    const short = await complete("short", two.slice(0, 1));
    expect(await short.json()).toMatchObject({ remove: true });
    expect(await hit("short")).toBeNull();
    // Only some, or one that's no hash.
    for (const [key, parts] of [
      ["some", [two[0], { size: 2 }]],
      ["shape", [{ size: 5, sha256: "A".repeat(64) }]],
    ] as const)
      expect((await complete(key, parts)).status, key).toBe(400);
  });

  it("evicts the oldest entries past the cap, refuses one larger than the cap or the plan, and releases an aborted one", async () => {
    const w = await world();
    const r = await registered(w);
    const seal = "Bearer " + (await personSeal());
    await w.stub.fetch("https://repo/ci/caches/policy", {
      method: "PUT",
      headers: { authorization: seal },
      body: JSON.stringify({ bytes: 10 }),
    });
    const repo = (path: string, body: unknown) =>
      w.stub.fetch("https://repo/ci" + r.path + "/caches" + path, {
        method: "POST",
        headers: { authorization: "Bearer " + r.seal },
        body: JSON.stringify(body),
      });
    const land = async (key: string, size: number): Promise<number> => {
      const res = await repo("", { key, version: V, size });
      expect(res.status, await res.clone().text()).toBe(201);
      const { cacheId } = await res.json<{ cacheId: number }>();
      const path = "/" + String(cacheId);
      expect(
        (await repo(path + "/upload", { uploadId: "u" + key })).status,
      ).toBe(200);
      const done = await repo(path + "/complete", {
        uploadId: "u" + key,
        size,
      });
      expect(done.status, await done.clone().text()).toBe(200);
      return cacheId;
    };
    const first = await land("a", 6);
    await land("b", 3);
    // c needs 4 of 10 with 9 held: a, the least recently used, goes.
    await land("c", 4);
    const listed = await (
      await w.stub.fetch(
        "https://repo/ci/caches?sort=created_at&direction=asc",
        {
          headers: { authorization: seal },
        },
      )
    ).json<Ci.Caches>();
    expect(listed.caches.map((c) => c.key)).toEqual(["b", "c"]);
    expect(listed.caches.some((c) => c.id === first)).toBe(false);
    // Larger than the cap: 413, and the plan's hold released.
    expect((await repo("", { key: "d", version: V, size: 11 })).status).toBe(
      413,
    );
    // The plan refuses: 403 with its message.
    w.reserve = {
      ok: false,
      reason: "over-limit",
      message: "over the plan's storage",
    };
    const refused = await repo("", { key: "e", version: V, size: 1 });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("over the plan's storage");
    w.reserve = { ok: true, reservationId: "res-2" };
    // An aborted upload holds nothing.
    const held = await repo("", { key: "f", version: V, size: 2 });
    const { cacheId } = await held.json<{ cacheId: number }>();
    expect((await repo("/" + String(cacheId) + "/abort", {})).status).toBe(200);
    const usage = await (
      await w.stub.fetch("https://repo/ci/caches/usage", {
        headers: { authorization: seal },
      })
    ).json<Ci.CacheUsage>();
    expect(usage).toEqual({ activeCachesSizeInBytes: 7, activeCachesCount: 2 });
  });

  it("keeps a pull_request_target job off the default branch's cache: it reads it, and writes a scope of its pull's own", async () => {
    const w = await world();
    const r = await registered(w);
    // The run's dispatch as pull_request_target's: at the default branch, for pull 7.
    await withAccess(w, (a) => {
      a.context.sql.exec(
        "UPDATE ci_dispatches SET body = json_set(body, '$.event', 'pull_request_target', '$.pr', json(?))",
        JSON.stringify({
          number: 7,
          baseRef: "main",
          baseSha: "a".repeat(40),
          headRef: "fix",
          fork: true,
        }),
      );
    });
    const base = "https://repo/ci/" + String(w.repoId) + r.path + "/caches";
    const door = (path: string, method: string, body?: string) =>
      handleRepoService(
        new Request(base + path, {
          method,
          headers: { authorization: "Bearer " + r.seal },
          ...(body === undefined ? {} : { body }),
        }),
        env,
        {},
      );
    const made = await door(
      "",
      "POST",
      JSON.stringify({ key: "npm-linux-1", version: V, size: 5 }),
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const scopes = await withAccess(w, (a) =>
      a.context.sql
        .exec<{ scope: string }>("SELECT scope FROM ci_caches")
        .toArray()
        .map((c) => c.scope),
    );
    expect(scopes).toEqual(["refs/pull/7/target"]);
  });
});

describe("the cache's rows", () => {
  const V = "c".repeat(64);
  /** A started job, with `n` ready entries of 1 byte in its branch's scope, used oldest first. */
  const filled = async (n: number) => {
    const w = await world();
    const r = await registered(w);
    await runInDurableObject(
      w.stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "WITH RECURSIVE i(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM i WHERE k < ?) " +
            "INSERT INTO ci_caches (scope, key, version, size, status, created_at, accessed_at) " +
            "SELECT 'refs/heads/main', 'npm-linux-' || k, ?, 1, 'ready', k, k FROM i",
          n,
          V,
        );
      },
    );
    const base = "https://repo/ci/" + String(w.repoId) + r.path + "/caches";
    const door = (path: string, method: string, body?: string) =>
      handleRepoService(
        new Request(base + path, {
          method,
          headers: { authorization: "Bearer " + r.seal },
          ...(body === undefined ? {} : { body }),
        }),
        env,
        {},
      );
    const seal = "Bearer " + (await personSeal());
    const call = (path: string, method = "GET") =>
      w.stub.fetch("https://repo" + path, {
        method,
        headers: { authorization: seal },
      });
    /** What `act` reads and writes, refusing an answer that isn't a success. */
    const rows = (act: () => Promise<Response>) =>
      rowsOf(w.stub, async () => {
        const res = await act();
        if (res.status >= 300)
          throw new Error(String(res.status) + " " + (await res.text()));
      });
    return { w, door, call, rows };
  };
  const ceiling = (method: string, path: string) => {
    const rows = CI_ROUTES.find(
      (x) => x.method === method && x.path === path,
    )?.rows;
    if (rows === undefined) throw new Error("no rows for " + path);
    return rows;
  };
  const RESERVE = ceiling("POST", "/ci/running/:jobId(\\d+)/caches");
  const LOOKUP = ceiling("POST", "/ci/running/:jobId(\\d+)/caches/lookup");
  const USAGE = ceiling("GET", "/ci/caches/usage");
  const LIST = ceiling("GET", "/ci/caches");
  const DELETE = ceiling("DELETE", "/ci/caches");

  it("grow with the entries held, and stay within what's declared at the most a cache holds", async () => {
    for (const n of [200, 2000, CiCachesOps.MAX_CACHE_ENTRIES]) {
      const c = await filled(n);
      const each: [
        string,
        { read: number; written: number },
        () => Promise<Response>,
      ][] = [
        [
          "lookup",
          LOOKUP,
          () =>
            c.door(
              "/lookup",
              "POST",
              JSON.stringify({ keys: ["none", "npm-linux-"], version: V }),
            ),
        ],
        ["usage", USAGE, () => c.call("/ci/caches/usage")],
        ["list", LIST, () => c.call("/ci/caches")],
        [
          "delete",
          DELETE,
          () => c.call("/ci/caches?key=npm-linux-9", "DELETE"),
        ],
        [
          "reserve",
          RESERVE,
          () =>
            c.door(
              "",
              "POST",
              JSON.stringify({ key: "new-key", version: V, size: 5 }),
            ),
        ],
      ];
      for (const [what, most, act] of each) {
        const r = await c.rows(act);
        expect(r.read, what + " at " + String(n)).toBeLessThanOrEqual(
          most.read,
        );
        expect(r.written, what + " at " + String(n)).toBeLessThanOrEqual(
          most.written,
        );
      }
    }
  }, 300_000);

  it("stay within what's declared when a save evicts a whole batch to make room", async () => {
    const c = await filled(2000);
    await c.w.stub.fetch("https://repo/ci/caches/policy", {
      method: "PUT",
      headers: { authorization: "Bearer " + (await personSeal()) },
      body: JSON.stringify({ bytes: 2000 }),
    });
    const r = await c.rows(() =>
      c.door(
        "",
        "POST",
        JSON.stringify({ key: "big", version: V, size: 1000 }),
      ),
    );
    expect(r.read).toBeLessThanOrEqual(RESERVE.read);
    expect(r.written).toBeLessThanOrEqual(RESERVE.written);
  }, 120_000);

  it("restore a broad prefix's newest entry from the newest made, and a prefix none of those match from its whole range", async () => {
    const c = await filled(1000);
    // 100 entries of another kind made after the thousand: none of the newest match npm-linux-.
    await runInDurableObject(
      c.w.stub,
      (_i: RepoDomain, state: DurableObjectState) => {
        state.storage.sql.exec(
          "WITH RECURSIVE i(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM i WHERE k < 100) " +
            "INSERT INTO ci_caches (scope, key, version, size, status, created_at, accessed_at) " +
            "SELECT 'refs/heads/main', 'pip-linux-' || k, ?, 1, 'ready', 2000 + k, 2000 + k FROM i",
          V,
        );
      },
    );
    const hit = async (prefix: string) => {
      const res = await c.door(
        "/lookup",
        "POST",
        JSON.stringify({ keys: ["none", prefix], version: V }),
      );
      const body: { hit?: { key: string } } = await res.json();
      return body.hit?.key;
    };
    expect(await hit("npm-linux-")).toBe("npm-linux-1000");
    expect(await hit("pip-linux-")).toBe("pip-linux-100");
    expect(await hit("npm-linux-99")).toBe("npm-linux-999");
    expect(await hit("go-")).toBeUndefined();
  }, 120_000);

  it("evict the least recently used past MAX_CACHE_ENTRIES", async () => {
    const c = await filled(CiCachesOps.MAX_CACHE_ENTRIES);
    const made = await c.door(
      "",
      "POST",
      JSON.stringify({ key: "new-key", version: V, size: 5 }),
    );
    expect(made.status, await made.clone().text()).toBe(201);
    const left = await runInDurableObject(
      c.w.stub,
      (_i: RepoDomain, state: DurableObjectState) =>
        state.storage.sql
          .exec<{ key: string }>(
            "SELECT key FROM ci_caches WHERE status IN ('ready', 'uploading') ORDER BY accessed_at, id LIMIT 1",
          )
          .one().key,
    );
    // npm-linux-1, the least recently used, made room.
    expect(left).toBe("npm-linux-2");
  }, 120_000);
});
