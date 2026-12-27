// git's calls on repo, end to end in the Workers runtime: RepoService checks git's claim, resolves
// the name in the directory D1 and forwards to the repository's RepoDomain, which decides and answers
// packs.ts's contract (refusals as answers, sent 200).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import { beforeAll, describe, expect, it } from "vitest";
import type { Principal } from "@githost/lib/claims";
import { frame } from "../src/packs/packs-client.ts";
import type { RefsRequest, RefsResult, Refused } from "../src/packs/packs.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import * as RefsSql from "../src/refs/refs-sql.ts";
import { addRepo } from "./directory.ts";
import { moveRef } from "./fixtures/ref-moves.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const MAIN = "2".repeat(40);
const TAG = "5".repeat(40);
const TAGGED = "1".repeat(40);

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

/** A repository in the directory and its RepoDomain, with refs. */
async function repository(
  repoId: number,
  name: string,
  visibility: Repo.Visibility,
  refs: readonly (readonly [string, string, string | null])[],
): Promise<void> {
  await addRepo(env.directory, { ownerId: 11, owner: "acme", repoId, name });
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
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
  await runInDurableObject(stub, (_: RepoDomain, state: DurableObjectState) => {
    for (const [ref, oid, peeled] of refs)
      state.storage.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, ?)",
        ref,
        oid,
        peeled,
      );
  });
}

/** git's service claim for `purpose`, on the owner's seal or for no one. */
async function gitClaim(
  purpose: "fetch" | "push",
  signedIn: boolean,
  token: Principal["token"] = null,
): Promise<string> {
  if (!signedIn)
    return testSeal({
      iss: "git",
      key: TEST_KEYS.gitPrivate,
      sub: { kind: "service", purpose, anonymous: true },
    });
  const seal = await testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { ...OWNER, token },
  });
  return testSeal({
    iss: "git",
    key: TEST_KEYS.gitPrivate,
    sub: { kind: "service", purpose, on: seal },
  });
}

function refsRequest(
  name: string,
  service: RefsRequest["service"],
  more: Partial<RefsRequest> = {},
): RefsRequest {
  return {
    repo: { owner: "acme", name },
    service,
    protocol: 2,
    symrefs: true,
    peel: true,
    unborn: true,
    ...more,
  };
}

async function postRefs(
  claim: string,
  req: RefsRequest,
): Promise<{ status: number; body: unknown }> {
  const res = await handleRepoService(
    new Request("https://repo/git/refs", {
      method: "POST",
      headers: {
        authorization: "Bearer " + claim,
        "content-type": "application/json",
      },
      body: JSON.stringify(req),
    }),
    env,
  );
  return { status: res.status, body: await res.json() };
}

beforeAll(async () => {
  await repository(901, "widgets", "private", [
    ["refs/heads/main", MAIN, null],
    ["refs/tags/v1", TAG, TAGGED],
    ["refs/reviews/7/head", MAIN, null],
  ]);
  await repository(902, "open", "public", [["refs/heads/main", MAIN, null]]);
  await repository(903, "empty", "private", []);
});

describe("RepoService POST /git/refs", () => {
  it("advertises the owner's refs and HEAD, with review refs left out and tags peeled", async () => {
    const got = await postRefs(
      await gitClaim("fetch", true),
      refsRequest("widgets", "upload-pack"),
    );
    expect(got).toEqual({
      status: 200,
      body: {
        head: { target: "refs/heads/main", oid: MAIN },
        refs: [
          { name: "refs/heads/main", oid: MAIN },
          { name: "refs/tags/v1", oid: TAG, peeled: TAGGED },
        ],
        capabilities: [],
      } satisfies RefsResult,
    });
  });

  it("advertises a public repository's saved work to who can write there, and to nobody else (githost#776)", async () => {
    const saved = "refs/heads/ended/helper/20261221T000000Z";
    await repository(904, "saves", "public", [
      ["refs/heads/main", MAIN, null],
      [saved, TAGGED, null],
      ["refs/tags/v1", TAG, TAGGED],
    ]);
    const names = async (
      signedIn: boolean,
      refPrefixes?: string[],
    ): Promise<string[]> => {
      const got = await postRefs(
        await gitClaim("fetch", signedIn),
        refsRequest("saves", "upload-pack", { refPrefixes }),
      );
      expect(got.status).toBe(200);
      return (got.body as RefsResult).refs.map((r) => r.name);
    };
    expect(await names(true)).toEqual([
      saved,
      "refs/heads/main",
      "refs/tags/v1",
    ]);
    expect(await names(false)).toEqual(["refs/heads/main", "refs/tags/v1"]);
    expect(await names(true, [saved])).toEqual([saved]);
    // git gives its credential only when it's challenged: a signed-out read naming one is, there or not.
    for (const name of [saved, saved.replace("helper", "nobody")]) {
      const got = await postRefs(
        await gitClaim("fetch", false),
        refsRequest("saves", "upload-pack", {
          refPrefixes: ["refs/tags/" + name, name],
        }),
      );
      expect(got.body).toMatchObject({ refused: "auth" });
    }
  });

  it("narrows to ls-refs' prefixes, finds the repository by any case, and leaves tags unpeeled when asked", async () => {
    const got = await postRefs(await gitClaim("fetch", true), {
      ...refsRequest("WIDGETS", "upload-pack", { refPrefixes: ["refs/tags/"] }),
      peel: false,
    });
    expect(got.body).toEqual({
      head: { target: "refs/heads/main", oid: MAIN },
      refs: [{ name: "refs/tags/v1", oid: TAG }],
      capabilities: [],
    });
  });

  it("reads each prefix as a range of names, a part of a name too, as many as 49, and past them advertises all", async () => {
    const refsOf = async (refPrefixes: string[]): Promise<unknown> =>
      Reflect.get(
        Object(
          (
            await postRefs(await gitClaim("fetch", true), {
              ...refsRequest("widgets", "upload-pack", { refPrefixes }),
              peel: false,
            })
          ).body,
        ),
        "refs",
      );
    expect(await refsOf(["refs/heads/ma", "refs/tags/v"])).toEqual([
      { name: "refs/heads/main", oid: MAIN },
      { name: "refs/tags/v1", oid: TAG },
    ]);
    expect(await refsOf(["refs/heads/mainline", "refs/notes/"])).toEqual([]);
    // git asks six prefixes for each ref a fetch names, so four refs are past 24: each narrows still.
    const others = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => "refs/x" + String(i));
    expect(await refsOf([...others(48), "refs/tags/v"])).toEqual([
      { name: "refs/tags/v1", oid: TAG },
    ]);
    expect(await refsOf([...others(49), "refs/tags/v"])).toEqual([
      { name: "refs/heads/main", oid: MAIN },
      { name: "refs/tags/v1", oid: TAG },
    ]);
  });

  it("answers a push's advertisement with repo's capabilities", async () => {
    const got = await postRefs(
      await gitClaim("push", true),
      refsRequest("widgets", "receive-pack", { protocol: 0, unborn: false }),
    );
    expect(got.status).toBe(200);
    expect(got.body).toEqual({
      head: { target: "refs/heads/main", oid: MAIN },
      refs: [
        { name: "refs/heads/main", oid: MAIN },
        { name: "refs/tags/v1", oid: TAG, peeled: TAGGED },
      ],
      capabilities: ["atomic", "push-options"],
    } satisfies RefsResult);
  });

  it("tells a push of the default branch's earlier tips, thinning out, and none from before it was forced", async () => {
    const oid = (n: number): string => n.toString(16).padStart(40, "0");
    await repository(9200, "behind", "private", []);
    const stub = env.RepoDomain.getByName(
      "r9200",
    ) as DurableObjectStub<RepoDomain>;
    const told = async (): Promise<string[]> => {
      const got = await postRefs(
        await gitClaim("push", true),
        refsRequest("behind", "receive-pack", { protocol: 0 }),
      );
      return (got.body as RefsResult).refs
        .filter((r) => r.name === ".have")
        .map((r) => r.oid);
    };
    const move = async (from: number, to: number): Promise<void> => {
      await runInDurableObject(
        stub,
        (_: RepoDomain, state: DurableObjectState) => {
          for (let n = from; n <= to; n++) {
            moveRef(state.storage.sql, "refs/heads/main", oid(n));
            moveRef(state.storage.sql, "refs/heads/side", oid(100_000 + n));
          }
        },
      );
    };
    await move(1, 1);
    expect(await told()).toEqual([]);
    await move(2, 4);
    expect(await told()).toEqual([oid(3), oid(2), oid(1)]);
    await move(5, 1000);
    const have = (await told()).map((o) => parseInt(o, 16));
    // The last 16, then 32 back, 64 back, and so on, and the first 16, which may have brought a large history in; none
    // of the other branch's.
    expect(have.slice(0, 16)).toEqual(
      Array.from({ length: 16 }, (_, i) => 999 - i),
    );
    expect(have.slice(16)).toEqual([
      968,
      936,
      872,
      744,
      488,
      ...Array.from({ length: 16 }, (_, i) => 16 - i),
    ]);
    const { read } = await runInDurableObject(
      stub,
      (_: RepoDomain, state: DurableObjectState) => {
        let rows = 0;
        const { sql } = state.storage;
        const counting = {
          exec: (q: string, ...args: SqlStorageValue[]) => {
            const cursor = sql.exec(q, ...args);
            const all = cursor.toArray();
            rows += cursor.rowsRead;
            return { toArray: () => all };
          },
        } as SqlStorage;
        RefsSql.selectEarlierTips(counting, "refs/heads/main");
        return { read: rows };
      },
    );
    expect(read).toBeLessThanOrEqual(40);

    // Forced: what it held before may be reclaimed, and git would leave out what isn't here.
    await runInDurableObject(
      stub,
      (_: RepoDomain, state: DurableObjectState) => {
        moveRef(state.storage.sql, "refs/heads/main", oid(2000));
        state.storage.sql.exec(
          "UPDATE ref_log SET replaced = 1 WHERE seq = (SELECT MAX(seq) FROM ref_log)",
        );
      },
    );
    expect(await told()).toEqual([]);
    await move(2001, 2002);
    expect(await told()).toEqual([oid(2001), oid(2000)]);
  });

  it("answers an empty repository's unborn HEAD", async () => {
    const got = await postRefs(
      await gitClaim("fetch", true),
      refsRequest("empty", "upload-pack"),
    );
    expect(got.body).toEqual({
      head: { target: "refs/heads/main", oid: null },
      refs: [],
      capabilities: [],
    });
  });

  it("serves a public repository signed out", async () => {
    const got = await postRefs(
      await gitClaim("fetch", false),
      refsRequest("open", "upload-pack"),
    );
    expect(got.status).toBe(200);
    expect(got.body).toMatchObject({ refs: [{ name: "refs/heads/main" }] });
  });

  it("asks a signed-out caller for credentials, for a private repository and a missing one alike", async () => {
    const auth: Refused = {
      refused: "auth",
      message: "authentication required",
    };
    for (const name of ["widgets", "nope"])
      expect(
        await postRefs(
          await gitClaim("fetch", false),
          refsRequest(name, "upload-pack"),
        ),
      ).toEqual({ status: 200, body: auth });
  });

  it("gives an owner's limited token only what its permissions name", async () => {
    const answered = async (
      service: RefsRequest["service"],
      scopes: NonNullable<Principal["token"]>["scopes"],
    ): Promise<unknown> => {
      const { body } = await postRefs(
        await gitClaim(service === "upload-pack" ? "fetch" : "push", true, {
          id: "t1",
          scopes,
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        }),
        refsRequest("widgets", service),
      );
      return Reflect.get(Object(body), "refused") ?? "told";
    };
    const none = { metadata: "read", issues: "write" } as const;
    expect(await answered("upload-pack", none)).toBe("forbidden");
    expect(await answered("receive-pack", none)).toBe("forbidden");
    const reads = { contents: "read" } as const;
    expect(await answered("upload-pack", reads)).toBe("told");
    expect(await answered("receive-pack", reads)).toBe("forbidden");
    expect(await answered("receive-pack", { contents: "write" })).toBe("told");
  });

  it("refuses a signed-out push's advertisement", async () => {
    const got = await postRefs(
      await gitClaim("push", false),
      refsRequest("open", "receive-pack", { protocol: 0 }),
    );
    expect(got.body).toEqual({
      refused: "auth",
      message: "authentication required",
    });
  });

  it("answers not-found for a missing repository to a signed-in caller", async () => {
    expect(
      await postRefs(
        await gitClaim("fetch", true),
        refsRequest("nope", "upload-pack"),
      ),
    ).toEqual({
      status: 200,
      body: { refused: "not-found", message: "repository not found" },
    });
  });

  it("takes only git's claim, for the service's own purpose: anything else is an error, not an answer", async () => {
    const fetchClaim = await gitClaim("fetch", true);
    const wrongPurpose = await postRefs(
      fetchClaim,
      refsRequest("widgets", "receive-pack"),
    );
    expect(wrongPurpose.status).toBe(403);
    const api = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "fetch", anonymous: true },
    });
    expect(
      (await postRefs(api, refsRequest("open", "upload-pack"))).status,
    ).toBe(403);
  });
});

describe("RepoService's git, of a repository that says nothing", () => {
  beforeAll(async () => {
    // As githost keeps them: a public repository has a row, a private one none.
    await env.facts
      .prepare(
        "INSERT INTO repo_facts (id, tenant, owner_lc, name, full_name, public, created_at) VALUES (902, 11, 'acme', 'open', 'acme/open', 1, 1) " +
          "ON CONFLICT (id) DO UPDATE SET public = 1",
      )
      .run();
    await env.facts
      .prepare("DELETE FROM repo_facts WHERE id IN (901, 903)")
      .run();
    await addRepo(env.directory, {
      ownerId: 11,
      owner: "acme",
      repoId: 912,
      name: "open.wiki",
    });
    await env.directory
      .prepare("UPDATE repos SET wiki_of = 902 WHERE id = 912")
      .run();
  });

  const WAITED = "still waiting";
  /** RepoService's answer where no RepoDomain says anything and the Tenant says who reads what, or WAITED. */
  async function quietly(
    path: "refs" | "fetch" | "receive",
    name: string,
    signedIn: boolean,
    readable = false,
  ): Promise<unknown> {
    const silent = {
      RepoDomain: {
        getByName: () => ({ fetch: () => new Promise(() => undefined) }),
      },
      TenantDomain: {
        getByName: () => ({
          fetch: (_: string, init: { body: string }) => {
            const { repos } = JSON.parse(init.body) as { repos: number[] };
            return Promise.resolve(
              Response.json({ readable: readable ? repos : [] }),
            );
          },
        }),
      },
    };
    const push = path === "receive";
    const repo = { owner: "acme", name };
    const body =
      path === "refs"
        ? JSON.stringify(refsRequest(name, "upload-pack"))
        : frame(
            push
              ? {
                  repo,
                  commands: [
                    { ref: "refs/heads/x", old: "0".repeat(40), new: MAIN },
                  ],
                  declared: null,
                  options: {
                    atomic: false,
                    pushOptions: [],
                    quiet: false,
                    agent: null,
                  },
                }
              : {
                  repo,
                  protocol: 2,
                  wants: [MAIN],
                  haves: [],
                  shallow: [],
                  deepen: null,
                  deepenSince: null,
                  deepenNot: [],
                  filter: null,
                  done: true,
                  caps: [],
                },
            new ReadableStream<Uint8Array>({ start: (c) => c.close() }),
          ).body;
    const res = handleRepoService(
      new Request("https://repo/git/" + path, {
        method: "POST",
        headers: {
          authorization:
            "Bearer " + (await gitClaim(push ? "push" : "fetch", signedIn)),
          "content-type": "application/json",
        },
        body,
      }),
      new Proxy(env, {
        get: (t, key): unknown =>
          Reflect.get(silent, key) ?? Reflect.get(t, key),
      }),
    ).then(async (r) => JSON.parse(await r.text()) as unknown);
    return await Promise.race([
      res,
      new Promise((r) => setTimeout(() => r(WAITED), 2_000)),
    ]);
  }

  it("asks a stranger for credentials at once, as for a missing one, and waits for a public one and its wiki", async () => {
    for (const path of ["refs", "fetch"] as const) {
      const missing = await quietly(path, "nope", false);
      expect(missing).toMatchObject({ refused: "auth" });
      expect(await quietly(path, "widgets", false)).toEqual(missing);
      for (const name of ["open", "open.wiki"])
        expect(await quietly(path, name, false), name).toBe(WAITED);
    }
  }, 20_000);

  it("is missing soon to somebody signed in its owner's Tenant doesn't know, and waits for a reader", async () => {
    for (const path of ["refs", "fetch", "receive"] as const) {
      const missing = await quietly(path, "nope", true);
      expect(missing).toMatchObject({ refused: "not-found" });
      expect(await quietly(path, "widgets", true)).toEqual(missing);
      expect(await quietly(path, "widgets", true, true)).toBe(WAITED);
    }
  }, 20_000);
});
