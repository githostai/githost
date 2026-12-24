// The front page's kept answers (code-front.ts), end to end through the typed client: with the engine
// faked on the Domain's port, what a reader gets, and how often the engine is asked for it.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  Fetcher,
} from "@cloudflare/workers-types";
import type { CodeAction, CodeGranted } from "@githost/engine/contract";
import { reads } from "@githost/directory/d1";
import type { Principal } from "@githost/lib/claims";
import { LEFT_OUT } from "@githost/lib/left-out";
import { describe, expect, it } from "vitest";
import * as CodeActor from "../src/code/code-actor.ts";
import { codeClient } from "../src/code/code-client.ts";
import * as CodeFront from "../src/code/code-front.ts";
import type { SurfaceAccess } from "../src/packs/packs.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

/** How the engine ends a rendered file that leaves nothing out: without it, an answer isn't kept. */
const NOTHING_LEFT_OUT = `${LEFT_OUT}[]-->`;
const FIRST = "2".repeat(40);
const SECOND = "3".repeat(40);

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

const LINKS = {
  blob: "/acme/front/blob?path={path}",
  tree: "/acme/front/tree?path={path}",
  raw: "/acme/front/raw?path={path}",
};

const stub = (repoId: number) =>
  env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;

const within = <T>(
  repoId: number,
  run: (domain: RepoDomain, state: DurableObjectState) => T | Promise<T>,
): Promise<T> => runInDurableObject(stub(repoId), run);

type Call = readonly [action: CodeAction, commit: unknown];

/** An engine whose README links to a file and shows an image, as the real one writes them. */
function answered(
  action: CodeAction,
  params: Engine.Params,
): Engine.Answer<unknown> {
  const commit = params["commit"];
  switch (action) {
    case "readme": {
      const links = params["links"] as typeof LINKS;
      const at = (link: string, path: string) =>
        link.replace("{path}", path).replaceAll("&", "&amp;");
      return {
        ok: true,
        value: {
          path: "README.md",
          name: "README.md",
          oid: "7".repeat(40),
          size: 5,
          markup: "markdown",
          html: `<p>${String(commit)} <a href="${at(links.blob, "docs/a%20b.md")}#user-content-x">a</a> <a href="${at(links.tree, "")}">all</a> <img src="${at(links.raw, "i.png")}"></p>${NOTHING_LEFT_OUT}`,
          truncated: false,
        },
      };
    }
    case "tree":
      return {
        ok: true,
        value: { commit, path: "", entries: [], truncated: false, total: 0 },
      };
    case "tree-commits":
      return {
        ok: true,
        value: {
          entries: {},
          commits: {},
          complete: true,
          scanned: 1,
          before: null,
        },
      };
    default:
      return { ok: true, value: [] };
  }
}

/** A repository whose branch is at FIRST, and its calls to the engine as they're made. */
async function repository(
  repoId: number,
  visibility: Repo.Visibility,
  answering = answered,
): Promise<Call[]> {
  const calls: Call[] = [];
  const name = "front" + String(repoId);
  await addRepo(env.directory, { ownerId: 11, owner: "acme", repoId, name });
  await within(repoId, (domain) => {
    const ports = domain.portsOf(reads(env.directory));
    domain.ports = {
      ...ports,
      engine: {
        ...ports.engine,
        code<T>(_: CodeGranted, action: CodeAction, params: Engine.Params) {
          const start = params["start"];
          calls.push([
            action,
            Array.isArray(start) ? start[0] : params["commit"],
          ]);
          // The fake's answers are the engine's JSON, which the caller types.
          return Promise.resolve(answering(action, params) as Engine.Answer<T>);
        },
      },
    };
  });
  const made = await stub(repoId).fetch("https://repo/", {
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
      ownerId: 11,
      tenantId: 11,
      name,
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  await moveTo(repoId, FIRST);
  return calls;
}

const moveTo = (repoId: number, oid: string): Promise<void> =>
  within(repoId, (_, state) => {
    state.storage.sql.exec(
      "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?1) ON CONFLICT (name) DO UPDATE SET oid = ?1",
      oid,
    );
  });

function contextOf(domain: RepoDomain): Repo.Context {
  const context = domain.initContext(reads(env.directory));
  if (context === undefined) throw new Error("no repository here");
  return context;
}

/** What the queue runs once the branch is quiet. */
const refresh = (repoId: number): Promise<void> =>
  within(repoId, async (domain) => {
    await CodeActor.receive(
      { context: contextOf(domain) },
      { type: "code/front" },
    );
  });

async function surface(signedIn: boolean): Promise<SurfaceAccess> {
  const claim = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: signedIn
      ? {
          kind: "service",
          purpose: "code",
          on: await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: OWNER,
          }),
        }
      : { kind: "service", purpose: "code", anonymous: true },
  });
  const RepoService: Fetcher = {
    fetch: (input: string, init?: RequestInit) =>
      handleRepoService(new Request(input, init), env, {}),
    connect() {
      throw new Error("RepoService takes no sockets");
    },
  };
  return { RepoService, claim };
}

const repoOf = (repoId: number) => ({
  owner: "acme",
  name: "front" + String(repoId),
});

/** A README's answer's HTML; "" for any other answer. */
const htmlOf = (r: Awaited<ReturnType<typeof readme>>): string =>
  "ok" in r && r.ok ? r.value.html : "";

/** The params of each row kept. */
const keptParams = (repoId: number): Promise<string[]> =>
  within(repoId, (_, state) =>
    state.storage.sql
      .exec<{ params: string }>("SELECT params FROM code_front")
      .toArray()
      .map((r) => r.params),
  );

const readme = async (
  repoId: number,
  q: { signedIn?: boolean; links?: typeof LINKS; ref?: string } = {},
) =>
  codeClient.read(await surface(q.signedIn ?? true), {
    repo: repoOf(repoId),
    action: "readme",
    params: {
      path: "",
      file: true,
      links: q.links ?? LINKS,
      ...(q.ref === undefined ? {} : { ref: q.ref }),
    },
  });

const waiting = (repoId: number): Promise<number[]> =>
  within(repoId, (_, state) =>
    state.storage.sql
      .exec<{ scheduled: number }>(
        "SELECT scheduled FROM actor_queue WHERE type = 'code/front'",
      )
      .toArray()
      .map((r) => r.scheduled),
  );

describe("the front page's kept answers", () => {
  it("answer all four of its reads with no engine, however long after", async () => {
    const calls = await repository(3901, "private");
    await refresh(3901);
    expect(calls.map(([a]) => a).sort()).toEqual([
      "log",
      "readme",
      "tree",
      "tree-commits",
    ]);
    calls.length = 0;
    // The code cache forgets after a day, and at a repack: neither is asked.
    await within(3901, (_, state) => {
      state.storage.sql.exec(
        "INSERT INTO pack_work (name, due_at, cursor) VALUES ('cache_epoch', NULL, '9') ON CONFLICT (name) DO UPDATE SET cursor = '9'",
      );
    });
    const a = await surface(true);
    const repo = repoOf(3901);
    const answers = [
      await readme(3901),
      await codeClient.read(a, { repo, action: "tree", params: { path: "" } }),
      await codeClient.read(a, {
        repo,
        action: "treeCommits",
        params: { path: "" },
      }),
      await codeClient.read(a, { repo, action: "log", params: { limit: 1 } }),
    ];
    for (const r of answers) expect(r).toMatchObject({ ok: true });
    expect(calls).toEqual([]);
  });

  it("give each reader's own links to one kept README", async () => {
    const calls = await repository(3902, "public");
    await refresh(3902);
    calls.length = 0;
    const mine = await readme(3902);
    expect(mine).toMatchObject({
      ok: true,
      value: {
        commit: FIRST,
        html: `<p>${FIRST} <a href="/acme/front/blob?path=docs/a%20b.md#user-content-x">a</a> <a href="/acme/front/tree?path=">all</a> <img src="/acme/front/raw?path=i.png"></p>${NOTHING_LEFT_OUT}`,
      },
    });
    // Renamed, or named with a ref: an `&` is written as HTML writes it, as the engine does.
    const theirs = await readme(3902, {
      links: {
        blob: "/New/name/blob?ref=main&path={path}",
        tree: "/New/name/tree?ref=main&path={path}",
        raw: "/New/name/raw?ref=main&path={path}",
      },
    });
    expect(htmlOf(theirs)).toContain(
      'href="/New/name/blob?ref=main&amp;path=docs/a%20b.md#user-content-x"',
    );
    expect(calls).toEqual([]);
  });

  it("leave a mark another README's text shows as it's written", async () => {
    const shown = `front-${"a".repeat(32)}-b:docs/x.md:`;
    await repository(3912, "public", (action, params) =>
      action === "readme"
        ? { ok: true, value: { html: `<p>${shown}</p>` } }
        : answered(action, params),
    );
    await refresh(3912);
    expect(htmlOf(await readme(3912))).toBe(`<p>${shown}</p>`);
  });

  it("go only to somebody who may read the repository", async () => {
    await repository(3903, "private");
    await refresh(3903);
    expect(await readme(3903)).toMatchObject({ ok: true });
    const stranger = await readme(3903, { signedIn: false });
    expect(JSON.stringify(stranger)).not.toContain(FIRST);
    expect(stranger).not.toMatchObject({ ok: true });
  });

  it("are never given for another commit: a moved branch is the engine's until they're worked out again", async () => {
    const calls = await repository(3904, "public");
    await refresh(3904);
    calls.length = 0;
    await moveTo(3904, SECOND);
    const between = await readme(3904);
    expect(htmlOf(between)).toContain(SECOND);
    expect(calls).toEqual([["readme", SECOND]]);
    await refresh(3904);
    calls.length = 0;
    const after = await readme(3904);
    expect(htmlOf(after)).toContain(SECOND);
    expect(calls).toEqual([]);
    // Nothing of the commit before is left.
    const params = await keptParams(3904);
    expect(params).toHaveLength(4);
    for (const p of params) expect(p).toContain(SECOND);
  });

  it("keep that there's no README, which was asked at every view", async () => {
    const calls = await repository(3905, "public", (action, params) =>
      action === "readme"
        ? {
            ok: false,
            status: 404,
            message: "README not found",
            detail: { error: "README not found" },
          }
        : answered(action, params),
    );
    await refresh(3905);
    calls.length = 0;
    expect(await readme(3905)).toEqual({
      ok: false,
      status: 404,
      value: { error: "README not found" },
    });
    expect(calls).toEqual([]);
  });

  it("don't keep an answer that's too large, nor ask for it again at each read", async () => {
    const calls = await repository(3906, "public", (action, params) => {
      const a = answered(action, params);
      return action === "tree" && a.ok
        ? {
            ok: true,
            value: { commit: params["commit"], x: "x".repeat(2 ** 20) },
          }
        : a;
    });
    await refresh(3906);
    calls.length = 0;
    const a = await surface(true);
    const tree = await codeClient.read(a, {
      repo: repoOf(3906),
      action: "tree",
      params: { path: "" },
    });
    expect(tree).toMatchObject({ ok: true });
    expect(calls).toEqual([["tree", FIRST]]);
    expect(await waiting(3906)).toEqual([]);
  });

  it("wait for the branch to be quiet: one row waiting, a little after its last move", async () => {
    await repository(3907, "public");
    const now = Date.now();
    await within(3907, (_, state) => {
      for (let i = 0; i < 50; i++)
        CodeFront.noteTip(state.storage.sql, now + i * 1_000);
    });
    expect(await waiting(3907)).toEqual([
      now + 49_000 + CodeFront.FRONT_QUIET_MS,
    ]);
  });

  it("leave every other read to the engine: a folder, another branch, a longer list", async () => {
    const calls = await repository(3908, "public");
    await refresh(3908);
    calls.length = 0;
    const a = await surface(true);
    const repo = repoOf(3908);
    await codeClient.read(a, {
      repo,
      action: "tree",
      params: { path: "docs" },
    });
    await codeClient.read(a, { repo, action: "log", params: { limit: 30 } });
    await codeClient.read(a, {
      repo,
      action: "readme",
      params: { path: "docs", links: LINKS },
    });
    expect(calls.map(([action]) => action)).toEqual(["tree", "log", "readme"]);
  });

  it("are filled by the read that finds none, once", async () => {
    const calls = await repository(3909, "public");
    expect(htmlOf(await readme(3909))).toContain(
      'href="/acme/front/blob?path=docs/a%20b.md#user-content-x"',
    );
    expect(htmlOf(await readme(3909))).toContain(FIRST);
    expect(calls).toEqual([["readme", FIRST]]);
  });

  it("aren't kept from an engine that fails or will say more later, and the failure is asked once", async () => {
    let answer: Engine.Answer<unknown> = {
      ok: false,
      status: 503,
      message: "The engine is starting",
      detail: {},
    };
    const calls = await repository(3910, "public", () => answer);
    const failed = await readme(3910);
    expect(failed).not.toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
    answer = { ok: true, value: { html: "<p>later</p>", hlLate: true } };
    const late = await readme(3910);
    expect(late).toMatchObject({ ok: true, value: { html: "<p>later</p>" } });
    expect(late).not.toMatchObject({ value: { hlLate: true } });
    await refresh(3910);
    expect(await keptParams(3910)).toEqual([]);
  });

  it("aren't kept when the branch moved while the engine answered, as a removal needs", async () => {
    await repository(3911, "public");
    const html = await within(3911, async (domain) => {
      const asked = CodeFront.askedOf("readme", {
        commit: FIRST,
        path: "",
        file: true,
        links: LINKS,
      });
      if (asked === undefined) throw new Error("not a front page's read");
      let tip = FIRST;
      const { sql } = contextOf(domain);
      const answer = await CodeFront.fill(
        sql,
        asked,
        () => tip,
        (params) => {
          tip = SECOND;
          CodeFront.dropAll(sql);
          return Promise.resolve(answered("readme", params));
        },
      );
      return JSON.stringify(answer);
    });
    // Whoever asked has their answer.
    expect(html).toContain(FIRST);
    expect(await keptParams(3911)).toEqual([]);
  });
});
