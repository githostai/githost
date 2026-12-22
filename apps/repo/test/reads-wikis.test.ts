// The search across wikis (GET /reads/wikis, githost/githost#385), end to end in the Workers runtime: real
// Tenants that are told of their repositories and wiki pages by their streams, the fact store their
// queues write, and the read that asks both. What nobody may learn is tried with the rows still there.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { reads } from "@githost/directory/d1";
import type { Principal } from "@githost/lib/claims";
import { applyAspectMigrations } from "@githost/lib/migrate";
import { beforeEach, describe, expect, it } from "vitest";
import type * as Reads from "../src/reads/reads.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { handleRepoService } from "../src/service.ts";
import type * as Directory from "../src/tenant/directory/directory.ts";
import type * as Ingest from "../src/tenant/ingest/ingest.ts";
import type * as Tenant from "../src/tenant/tenant.ts";
import type { TenantDomain } from "../src/tenant/tenant-domain.ts";
import * as WikiTextOps from "../src/tenant/wiki-text/wiki-text-ops.ts";
import * as WikiTextSql from "../src/tenant/wiki-text/wiki-text-sql.ts";
import { addAccount, addRepo, applyDirectory } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { PLAIN_FACTS } from "./fixtures/facts.ts";

const MONA = 9101;
const LISA = 9102;
const ORG = 9104;
const AGENT = 2 ** 40 + 9001;
const LOGINS = new Map([
  [MONA, "mona"],
  [LISA, "lisa"],
  [ORG, "kiosk-co"],
]);
const OPEN = 9501;
const LEDGER = 9502;

type Token = NonNullable<Principal["token"]>;
const tokenOf = (
  scopes: Token["scopes"],
  repos: Token["repos"] = "all",
): Token => ({
  id: "t1",
  scopes,
  repos,
  refs: null,
  paths: null,
  expiresAt: null,
  agentsOrg: null,
});

const person = (id: number, token: Token | null = null): Principal => ({
  kind: "user",
  id,
  login: LOGINS.get(id) ?? "",
  owner: null,
  chain: [],
  token,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});

const sealOf = (sub: Principal): Promise<string> =>
  testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub });

const service = (iss: "auth" | "repo", purpose: string): Promise<string> =>
  testSeal({
    iss,
    key: iss === "auth" ? TEST_KEYS.authPrivate : TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose, anonymous: true },
  });

const stub = (id: number) => env.TenantDomain.getByName("t" + String(id));

async function tenant(
  id: number,
  method: string,
  path: string,
  seal: string,
  body: unknown = null,
): Promise<void> {
  const res = await stub(id).fetch("https://tenant.local" + path, {
    method,
    headers: {
      Authorization: "Bearer " + seal,
      ...(body === null ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === null ? {} : { body: JSON.stringify(body) }),
  });
  if (res.status >= 300)
    throw new Error(
      `${method} ${path}: ${String(res.status)} ${await res.text()}`,
    );
}

/** Each stream's next place. */
const places = new Map<string, number>();

/** An event as its sender writes it, its place in the stream given here. */
type Sent = Ingest.StreamEvent extends infer E
  ? E extends Ingest.StreamEvent
    ? Omit<E, "seq" | "at">
    : never
  : never;

async function tell(
  tenantId: number,
  stream: Ingest.StreamRef,
  ...events: readonly Sent[]
): Promise<void> {
  const key = [tenantId, stream.kind, stream.id].join(":");
  const from = places.get(key) ?? 0;
  places.set(key, from + events.length);
  await tenant(
    tenantId,
    "POST",
    "/replication/deliver",
    await service(stream.kind === "repo" ? "repo" : "auth", "replication"),
    {
      stream,
      events: events.map((e, i) => ({ ...e, seq: from + i + 1, at: 0 })),
    },
  );
}

const repoStream = (id: number): Ingest.StreamRef => ({ kind: "repo", id });

const facts = (repoId: number, hasWiki: boolean): Sent => ({
  type: "repo/facts",
  ...PLAIN_FACTS,
  repoId,
  description: null,
  defaultBranch: "main",
  parentId: null,
  updatedAt: 1,
  pushedAt: null,
  lastPush: null,
  refs: 1,
  openPulls: 0,
  hasWiki,
});

const page = (
  repoId: number,
  path: string,
  title: string,
  text: string,
): Sent => ({
  type: "wiki/page",
  repoId,
  path,
  title,
  text,
  updatedAt: null,
  updatedBy: null,
});

async function repo(
  owner: number,
  repoId: number,
  name: string,
  visibility: "public" | "private" | "internal",
  ...pages: readonly Sent[]
): Promise<void> {
  await addRepo(env.directory, {
    ownerId: owner,
    owner: LOGINS.get(owner) ?? "",
    repoId,
    name,
  });
  await tell(
    owner,
    repoStream(repoId),
    { type: "repo/created", repoId, name, ownerId: owner, visibility },
    facts(repoId, true),
    ...pages,
  );
}

/** Run the Tenant's queue until it has nothing left, or `turns` times. */
async function drain(id: number, turns = 40): Promise<void> {
  for (let left = 1, i = 0; left > 0 && i < turns; i++)
    left = await runInDurableObject(
      stub(id),
      async (instance: TenantDomain, state: DurableObjectState) => {
        // Due now, whatever it waits for: its time, or the wait after a failure.
        state.storage.sql.exec(
          "UPDATE actor_queue SET scheduled = 0, heldUntil = NULL",
        );
        await instance.alarm();
        return state.storage.sql
          .exec<{ n: number }>("SELECT count(*) AS n FROM actor_queue")
          .one().n;
      },
    );
}

/** The store's files of a repository's wiki. */
const stored = async (repoId: number): Promise<string[]> =>
  (
    await env.facts
      .prepare("SELECT path FROM wiki_facts WHERE repo_id = ? ORDER BY path")
      .bind(repoId)
      .all<{ path: string }>()
  ).results.map((r) => r.path);

async function ask(by: Principal | null, query: string): Promise<Response> {
  const sub =
    by === null
      ? { kind: "service" as const, purpose: "reads", anonymous: true as const }
      : { kind: "service" as const, purpose: "reads", on: await sealOf(by) };
  return handleRepoService(
    new Request("https://repo.local/reads/wikis?" + query, {
      headers: {
        Authorization:
          "Bearer " +
          (await testSeal({ iss: "api", key: TEST_KEYS.apiPrivate, sub })),
      },
    }),
    env,
  );
}

async function search(
  by: Principal | null,
  query: string,
): Promise<Reads.WikisAnswer> {
  const res = await ask(by, query);
  expect(res.status).toBe(200);
  return res.json<Reads.WikisAnswer>();
}

const found = async (by: Principal | null, query: string): Promise<string[]> =>
  (await search(by, query)).pages.map((p) => p.repoName + "/" + p.name);

describe("the search across wikis", () => {
  beforeEach(async () => {
    places.clear();
    await applyDirectory(env.directory);
    await env.directory.batch([
      env.directory.prepare("DELETE FROM repos WHERE owner_id >= 9101"),
      env.directory.prepare("DELETE FROM repo_tenants WHERE id >= 9501"),
    ]);
    await env.facts.batch([
      env.facts.prepare("DELETE FROM wiki_facts"),
      env.facts.prepare("DELETE FROM repo_facts"),
    ]);
    const remove = await service("auth", "delete");
    const construct = await service("auth", "construct");
    for (const id of [MONA, LISA, ORG]) {
      await tenant(id, "DELETE", "/", remove);
      const kind = id === ORG ? "Organization" : "User";
      await addAccount(env.directory, { id, login: LOGINS.get(id) ?? "" });
      await tenant(id, "POST", "/", construct, {
        tenantId: id,
        kind,
        firstOwner: id === ORG ? MONA : null,
      });
      await tell(
        id,
        { kind: "account", id },
        {
          type: "account/created",
          accountId: id,
          login: LOGINS.get(id) ?? "",
          kind,
          ownerId: null,
          name: LOGINS.get(id) ?? "",
        },
      );
    }
    await drain(ORG);
    await repo(
      MONA,
      OPEN,
      "atlas",
      "public",
      page(
        OPEN,
        "Quokka.md",
        "Quokka",
        "# Quokka\nwhat a quokka eats\nand where",
      ),
      page(OPEN, "Log.md", "Log", "a long day, and in it one quokka seen"),
      page(OPEN, "Home.md", "Home", "start here"),
    );
    await repo(
      ORG,
      LEDGER,
      "ledger",
      "private",
      page(LEDGER, "Secret-Quokka.md", "Secret Quokka", "the quokka budget"),
    );
    await drain(MONA);
    await drain(ORG);
  });

  it("finds everyone's public pages and the reader's own in one order, with the lines that say it", async () => {
    const { pages, ...rest } = await search(person(MONA), "q=quokka");
    expect(rest).toEqual({ more: false });
    expect(pages.map((p) => [p.repoName, p.name, p.visibility])).toEqual([
      ["ledger", "Secret-Quokka", "private"],
      ["atlas", "Quokka", "public"],
      ["atlas", "Log", "public"],
    ]);
    expect(pages[1]).toEqual({
      repoId: OPEN,
      ownerId: MONA,
      ownerLogin: "mona",
      repoName: "atlas",
      visibility: "public",
      name: "Quokka",
      path: "Quokka.md",
      title: "Quokka",
      titleRanges: [[0, 6]],
      lines: [
        { text: "# Quokka", ranges: [[2, 8]], before: false, after: false },
        {
          text: "what a quokka eats",
          ranges: [[7, 13]],
          before: false,
          after: false,
        },
      ],
      updatedAt: null,
      updatedBy: null,
    });
    expect(pages[0]?.lines.map((l) => l.text)).toEqual(["the quokka budget"]);
  });

  it("finds a page by a whole sentence of it", async () => {
    await repo(
      MONA,
      9513,
      "herd",
      "public",
      page(
        9513,
        "Ibex.md",
        "Ibex",
        "an ibex climbs the steep wet rocks at dawn",
      ),
    );
    await drain(MONA);
    const q =
      "q=" + encodeURIComponent("ibex climbs the steep wet rocks at dawn");
    expect(await search(null, q)).toMatchObject({
      pages: [{ name: "Ibex" }],
      more: false,
    });
    expect((await search(null, q)).incomplete).toBeUndefined();
  });

  it("shows a stranger, signed in or not, only what's public, and says nothing of the rest", async () => {
    for (const by of [null, person(LISA)]) {
      const answer = await search(by, "q=quokka");
      expect(answer.pages.map((p) => p.name)).toEqual(["Quokka", "Log"]);
      expect(Object.keys(answer).toSorted()).toEqual(["more", "pages"]);
      // A word only the private page says is answered as a word no page says.
      expect(await search(by, "q=budget")).toEqual(
        await search(by, "q=nosuchword"),
      );
    }
  });

  it("gives a token without contents no private page, and says so whether or not one matches", async () => {
    const bare = person(MONA, tokenOf({ metadata: "read", issues: "read" }));
    const some = await search(bare, "q=quokka");
    expect(some.pages.map((p) => p.repoName)).toEqual(["atlas", "atlas"]);
    expect(some.withheld).toEqual(["contents"]);
    expect(await search(bare, "q=budget")).toEqual(
      await search(bare, "q=nosuchword"),
    );
    const reads = tokenOf({ metadata: "read", contents: "read" });
    expect(await found(person(MONA, reads), "q=budget")).toEqual([
      "ledger/Secret-Quokka",
    ]);
    // Nor one whose token names other repositories.
    const elsewhere = { ...reads, repos: [OPEN] };
    expect(await found(person(MONA, elsewhere), "q=budget")).toEqual([]);
  });

  it("gives an agent a private page only once it's given that repository", async () => {
    const agent: Principal = {
      ...person(AGENT),
      kind: "agent",
      login: "mona/scout",
      owner: MONA,
      chain: [MONA],
      grantVersion: 1,
    };
    await repo(
      MONA,
      9503,
      "diary",
      "private",
      page(9503, "Day.md", "Day", "a quokka budget"),
    );
    const stands = (version: number): Promise<void> =>
      tell(
        MONA,
        { kind: "account", id: AGENT },
        ...(version === 1
          ? [
              {
                type: "account/created" as const,
                accountId: AGENT,
                login: "mona/scout",
                kind: "Bot" as const,
                ownerId: MONA,
                name: "scout",
              },
            ]
          : []),
        {
          type: "account/standing",
          accountId: AGENT,
          version,
          state: "live",
          stopped: null,
          given: null,
        },
        ...(version === 1
          ? [
              {
                type: "account/chain" as const,
                accountId: AGENT,
                chain: [MONA],
              },
            ]
          : []),
      );
    const row = `/reach/access/9503/${String(AGENT)}`;
    const owner = await sealOf(person(MONA));
    await stands(1);
    await drain(MONA);
    expect(await found(agent, "q=budget")).toEqual([]);
    expect(await found(agent, "q=eats")).toEqual(["atlas/Quokka"]);
    await stands(2);
    await drain(MONA);
    const now = { ...agent, grantVersion: 2 };
    expect(await found(now, "q=budget")).toEqual([]);
    const role = { role: "read", refs: null, paths: null };
    await tenant(MONA, "PUT", row, owner, role);
    expect(await found(now, "q=budget")).toEqual(["diary/Day"]);
    await tenant(MONA, "DELETE", row, owner);
    expect(await found(now, "q=budget")).toEqual([]);
  });

  it("hides a repository made private at once, and then takes its rows out of the store", async () => {
    await tell(MONA, repoStream(OPEN), {
      type: "repo/visibility",
      repoId: OPEN,
      visibility: "private",
    });
    // The store hasn't heard: its rows are all there.
    expect(await stored(OPEN)).toHaveLength(3);
    for (const by of [null, person(LISA)])
      expect(await search(by, "q=quokka")).toEqual(
        await search(by, "q=nosuchword"),
      );
    // Its owner still finds it, each page once.
    expect(await found(person(MONA), "q=eats")).toEqual(["atlas/Quokka"]);
    await drain(MONA);
    expect(await stored(OPEN)).toEqual([]);
    expect(await found(person(MONA), "q=eats")).toEqual(["atlas/Quokka"]);
    // Public again, they're all back.
    await tell(MONA, repoStream(OPEN), {
      type: "repo/visibility",
      repoId: OPEN,
      visibility: "public",
    });
    await drain(MONA);
    expect(await found(null, "q=quokka")).toEqual([
      "atlas/Quokka",
      "atlas/Log",
    ]);
  });

  it("takes a repository made private out of the store though the first tries fail", async () => {
    const last = env.facts.prepare(
      "SELECT name FROM d1_migrations ORDER BY id DESC LIMIT 1",
    );
    const name = (await last.first<{ name: string }>())?.name ?? "";
    expect(name).not.toBe("");
    // A store whose schema is behind the code's refuses every write.
    await env.facts
      .prepare("DELETE FROM d1_migrations WHERE name = ?")
      .bind(name)
      .run();
    await tell(MONA, repoStream(OPEN), {
      type: "repo/visibility",
      repoId: OPEN,
      visibility: "private",
    });
    await drain(MONA, 3);
    expect(await stored(OPEN)).toHaveLength(3);
    expect(await found(null, "q=quokka")).toEqual([]);
    await env.facts
      .prepare("INSERT INTO d1_migrations (name) VALUES (?)")
      .bind(name)
      .run();
    await drain(MONA);
    expect(await stored(OPEN)).toEqual([]);
  });

  it("finds the one page someone may read behind any number they can't", async () => {
    // 1,100 better matches than it, in a wiki LISA can't read.
    const names = Array.from({ length: 1_100 }, (_, i) => "P" + String(i));
    await repo(ORG, 9506, "vault", "private");
    for (let i = 0; i < names.length; i += 100)
      await tell(
        ORG,
        repoStream(9506),
        ...names
          .slice(i, i + 100)
          .map((n) => page(9506, n + ".md", "Numbat", "numbat")),
      );
    await repo(
      ORG,
      9507,
      "commons",
      "private",
      page(
        9507,
        "Zoo.md",
        "Zoo",
        "among many other animals of every kind, a numbat",
      ),
    );
    const given = { grants: [{ id: LISA, role: "read" }] };
    const acceptance = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "acceptance", anonymous: true },
    });
    await tenant(ORG, "POST", "/reach/access/9507", acceptance, given);
    await drain(ORG);
    expect(await search(person(LISA), "q=numbat")).toMatchObject({
      pages: [{ repoName: "commons", name: "Zoo" }],
      more: false,
    });
    // The same where a token names the one repository.
    const token = tokenOf({ metadata: "read", contents: "read" }, [9507]);
    expect(await found(person(MONA, token), "q=numbat")).toEqual([
      "commons/Zoo",
    ]);
  });

  it("searches the wikis someone reads, one page or 5,000 in the others", async () => {
    await repo(
      ORG,
      9511,
      "commons",
      "private",
      page(9511, "Zoo.md", "Zoo", "a echidna"),
    );
    await repo(ORG, 9512, "vault", "private");
    const acceptance = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "acceptance", anonymous: true },
    });
    await tenant(ORG, "POST", "/reach/access/9511", acceptance, {
      grants: [{ id: LISA, role: "read" }],
    });
    await drain(ORG);
    const before = await search(person(LISA), "q=echidna");
    expect(before).toMatchObject({ pages: [{ name: "Zoo" }], more: false });
    await runInDurableObject(stub(ORG), (instance: TenantDomain) => {
      const c = instance.initContext(reads(env.directory));
      if (c === undefined) throw new Error("not constructed");
      for (let i = 0; i < 5_000; i++)
        WikiTextSql.upsertPage(c.sql, {
          repoId: 9512,
          path: "Q" + String(i) + ".md",
          title: "Q",
          text: "a echidna",
          updatedAt: null,
          updatedBy: null,
        });
    });
    expect(await search(person(LISA), "q=echidna")).toEqual(before);
    // The word a repository has in the index is nobody's to search by.
    expect((await search(person(LISA), "q=r9511")).pages).toEqual([]);
  });

  /** One Tenant's search for `q`, and the rows it reads. */
  const searchedBy = (
    c: Tenant.Context,
    reader: Directory.Reader,
    q: string,
  ): { read: number; found: number; incomplete: boolean } => {
    const cursors: { rowsRead: number }[] = [];
    const sql = new Proxy(c.sql, {
      get(target, key) {
        if (key !== "exec") return Reflect.get(target, key) as unknown;
        return (query: string, ...bindings: unknown[]) => {
          const cursor = target.exec(query, ...bindings);
          cursors.push(cursor);
          return cursor;
        };
      },
    });
    const { wikis, incomplete } = WikiTextOps.found(
      { ...c, sql },
      reader,
      q,
      {},
      100,
    );
    return {
      read: cursors.reduce((t, k) => t + k.rowsRead, 0),
      found: wikis.length,
      incomplete: incomplete === true,
    };
  };

  it("says when it stopped before the last page someone may read, and reads no more for the rest", async () => {
    const acceptance = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "acceptance", anonymous: true },
    });
    /** `n` pages of `repoId` that say "ocelot", then LISA's search for it. */
    const after = (
      n: number,
      repoId: (i: number) => number,
    ): Promise<ReturnType<typeof searchedBy>> =>
      runInDurableObject(stub(ORG), (instance: TenantDomain) => {
        const c = instance.initContext(reads(env.directory));
        if (c === undefined) throw new Error("not constructed");
        const { have } = c.sql
          .exec<{ have: number }>("SELECT count(*) AS have FROM wiki_text")
          .one();
        for (let i = 0; i < n; i++)
          WikiTextSql.upsertPage(c.sql, {
            repoId: repoId(i),
            path: "O" + String(have + i) + ".md",
            title: "O",
            text: "an ocelot",
            updatedAt: null,
            updatedBy: null,
          });
        return searchedBy(
          c,
          {
            kind: "account",
            accounts: [LISA],
            tokenRepos: null,
            tokenScopes: null,
          },
          "ocelot",
        );
      });
    await runInDurableObject(
      stub(ORG),
      (_instance: TenantDomain, state: DurableObjectState) => {
        // 300 private repositories with wikis: LISA is given the first 100 below.
        state.storage.sql.exec(
          "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300) " +
            "INSERT INTO repos (repo_id, name, owner_id, visibility, has_wiki, created_at, updated_at) " +
            "SELECT 20000 + i, 'w-' || i, ?, 'private', 1, 0, 0 FROM n",
          ORG,
        );
      },
    );
    const give = async (i: number): Promise<void> => {
      await tenant(
        ORG,
        "POST",
        "/reach/access/" + String(20000 + i),
        acceptance,
        { grants: [{ id: LISA, role: "read" }] },
      );
    };
    // Two others are hers since the tests above.
    const hers = await runInDurableObject(
      stub(ORG),
      (instance: TenantDomain) => {
        const c = instance.initContext(reads(env.directory));
        if (c === undefined) throw new Error("not constructed");
        return c.sql
          .exec(
            "SELECT DISTINCT repo_id FROM access WHERE account_id = ?",
            LISA,
          )
          .toArray().length;
      },
    );
    for (let i = 1; i <= 100 - hers; i++) await give(i);
    const full = await after(250, (i) => 20001 + (i % 50));
    expect(full).toMatchObject({ found: 100, incomplete: false });
    const others = await after(5_000, () => 20300);
    expect(others).toEqual(full);
    const more = await after(1, () => 20001);
    expect(more).toMatchObject({ found: 100, incomplete: true });
    console.log("wiki search rows, some of its wikis: " + JSON.stringify(more));
    expect(more.read).toBeLessThanOrEqual(6_000);
  });

  it("carries every page into the index that has its repository, and finds it there", async () => {
    await runInDurableObject(
      env.RepoDomain.getByName("wiki-words"),
      (_instance: RepoDomain, state: DurableObjectState) => {
        const { sql } = state.storage;
        applyAspectMigrations(
          state.storage,
          WikiTextSql.migrations.filter((m) => m.version === 1),
        );
        // As version 1 wrote them, one replaced and one gone since, so rowids have gaps.
        for (const [id, repoId, path, text] of [
          [1, 7, "Home.md", "the first draft"],
          [3, 7, "Müller.md", "straße 'quoted' text"],
          [9, 71, "Home.md", ""],
        ] as const) {
          sql.exec(
            "INSERT INTO wiki_text (id, repo_id, path, title, updated_at, updated_by) VALUES (?, ?, ?, ?, 5, 6)",
            id,
            repoId,
            path,
            "Title " + String(id),
          );
          sql.exec(
            "INSERT INTO wiki_text_fts (rowid, title, text) VALUES (?, ?, ?)",
            id,
            "Title " + String(id),
            text,
          );
        }
        const pagesOf = (repoId: number) =>
          WikiTextSql.selectPagesAfter(sql, repoId, "", 10);
        applyAspectMigrations(state.storage, WikiTextSql.migrations);
        expect(pagesOf(7)).toEqual([
          {
            path: "Home.md",
            title: "Title 1",
            text: "the first draft",
            updatedAt: 5,
            updatedBy: 6,
          },
          {
            path: "Müller.md",
            title: "Title 3",
            text: "straße 'quoted' text",
            updatedAt: 5,
            updatedBy: 6,
          },
        ]);
        expect(pagesOf(71)).toHaveLength(1);
        const matching = (match: string): number[] =>
          sql
            .exec<{ id: number }>(
              "SELECT rowid AS id FROM wiki_words WHERE wiki_words MATCH ? ORDER BY rowid",
              match,
            )
            .toArray()
            .map((r) => r.id);
        // One repository's word is no start of another's.
        expect(matching("{repo} : (r7)")).toEqual([1, 3]);
        expect(matching("{repo} : (r71) AND ({title} : (title))")).toEqual([9]);
        expect(matching("muller OR quoted")).toEqual([3]);
        // What it held is written, replaced and removed as before.
        WikiTextSql.upsertPage(sql, {
          repoId: 7,
          path: "Home.md",
          title: "Home",
          text: "the second",
          updatedAt: null,
          updatedBy: null,
        });
        expect(matching("draft")).toEqual([]);
        expect(matching("second")).toEqual([1]);
        WikiTextSql.removeRepoPages(sql, 7);
        expect(matching("{repo} : (r7 OR r71)")).toEqual([9]);
      },
    );
  });

  it("reads rows for the matches it ranks, and no more past the newest 5,000", async () => {
    // MONA owns the organization: every one of its repositories ranks for her, through the rule's
    // own query, as for any reader with a role there.
    await repo(ORG, 9508, "notes", "private");
    await drain(ORG);
    const reader = {
      kind: "account" as const,
      accounts: [MONA],
      grant: null,
      tokenRepos: null,
      tokenScopes: null,
    };
    /** Pages matching "wombat" up to `n`, then what one search reads. */
    const readsAt = (n: number): Promise<{ read: number; found: number }> =>
      runInDurableObject(stub(ORG), async (instance: TenantDomain) => {
        const c = instance.initContext(reads(env.directory));
        if (c === undefined) throw new Error("not constructed");
        const have = c.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM wiki_text WHERE repo_id = 9508",
          )
          .one().n;
        for (let i = have; i < n; i++)
          WikiTextSql.upsertPage(c.sql, {
            repoId: 9508,
            path: "W" + String(i) + ".md",
            title: "W" + String(i),
            text: "a wombat, number " + String(i),
            updatedAt: null,
            updatedBy: null,
          });
        return searchedBy(c, reader, "wombat");
      });
    const few = await readsAt(1_000);
    const cap = await readsAt(5_000);
    const past = await readsAt(6_000);
    console.log("wiki search rows: " + JSON.stringify({ few, cap, past }));
    expect([few.found, cap.found, past.found]).toEqual([100, 100, 100]);
    // Past the newest 5,000 matches, more of them cost nothing.
    expect(past.read).toBeLessThanOrEqual(cap.read + 50);
    expect(cap.read).toBeGreaterThan(few.read);
  });

  it("hides a wiki turned off at once, public or private, and takes a public one's rows out", async () => {
    await tell(MONA, repoStream(OPEN), facts(OPEN, false));
    await tell(ORG, repoStream(LEDGER), facts(LEDGER, false));
    expect(await stored(OPEN)).toHaveLength(3);
    expect(await search(person(MONA), "q=quokka")).toEqual({
      pages: [],
      more: false,
    });
    await drain(MONA);
    expect(await stored(OPEN)).toEqual([]);
    await tell(MONA, repoStream(OPEN), facts(OPEN, true));
    await tell(ORG, repoStream(LEDGER), facts(LEDGER, true));
    await drain(MONA);
    expect(await found(person(MONA), "q=quokka")).toHaveLength(3);
  });

  it("shows no wiki whose repository hasn't said it's on", async () => {
    await runInDurableObject(
      stub(MONA),
      (_i: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE repos SET has_wiki = 0");
      },
    );
    expect(await found(null, "q=quokka")).toEqual([]);
  });

  it("takes a repository's pages out of the store when it's deleted or leaves", async () => {
    await tell(MONA, repoStream(OPEN), {
      type: "repo/deleted",
      repoId: OPEN,
    });
    expect(await found(null, "q=quokka")).toEqual([]);
    await drain(MONA);
    expect(await stored(OPEN)).toEqual([]);
  });

  it("follows a page written again and one removed, while the rest stay", async () => {
    await tell(
      MONA,
      repoStream(OPEN),
      page(OPEN, "Quokka.md", "Wombat", "what a wombat digs"),
      { type: "wiki/page-removed", repoId: OPEN, path: "Log.md" },
    );
    await drain(MONA);
    expect(await found(null, "q=quokka")).toEqual([]);
    expect(await found(null, "q=wombat")).toEqual(["atlas/Quokka"]);
    expect(await stored(OPEN)).toEqual(["Home.md", "Quokka.md"]);
  });

  it("sends a big wiki a step at a time, and again when the Tenant's facts are rebuilt", async () => {
    await repo(
      MONA,
      9504,
      "big",
      "public",
      ...Array.from({ length: 45 }, (_, i) =>
        page(9504, "P" + String(100 + i) + ".md", "P", "platypus"),
      ),
    );
    await drain(MONA);
    expect(await stored(9504)).toHaveLength(45);
    const first = await search(null, "q=platypus&page=1&perPage=20");
    const third = await search(null, "q=platypus&page=3&perPage=20");
    expect([first.pages.length, first.more]).toEqual([20, true]);
    expect([third.pages.length, third.more]).toEqual([5, false]);
    // What the one-time pass does for pages stored before this shipped.
    await env.facts.prepare("DELETE FROM wiki_facts").run();
    await runInDurableObject(
      stub(MONA),
      (_i: TenantDomain, state: DurableObjectState) => {
        state.storage.sql.exec("UPDATE facts_state SET backfill_after = 0");
      },
    );
    await tell(MONA, repoStream(OPEN), facts(OPEN, true));
    await drain(MONA);
    expect(await stored(9504)).toHaveLength(45);
    expect(await stored(OPEN)).toHaveLength(3);
  });

  it("finds a word deep in a long page, public or not, and none past what's kept", async () => {
    const long = (word: string): string =>
      "filler ".repeat(8_000) + word + " filler".repeat(2_000) + " toolate";
    await repo(
      MONA,
      9506,
      "deep",
      "public",
      page(9506, "L.md", "L", long("axolotl")),
    );
    await repo(
      MONA,
      9507,
      "deeper",
      "private",
      page(9507, "L.md", "L", long("capybara")),
    );
    await drain(MONA);
    expect(await found(null, "q=axolotl")).toHaveLength(1);
    expect(await found(null, "q=capybara")).toEqual([]);
    expect(await found(person(MONA), "q=capybara")).toHaveLength(1);
    expect(await found(person(MONA), "q=toolate")).toEqual([]);
  });

  it("says nothing different when pages among the best were withheld", async () => {
    await repo(
      LISA,
      9505,
      "other",
      "public",
      page(9505, "A.md", "A", "quokka"),
    );
    await drain(LISA);
    const all = await search(null, "q=quokka");
    expect(all.pages).toHaveLength(3);
    await tell(LISA, repoStream(9505), {
      type: "repo/visibility",
      repoId: 9505,
      visibility: "private",
    });
    const fewer = await search(null, "q=quokka");
    expect(fewer).toEqual({
      pages: all.pages.filter((p) => p.repoId !== 9505),
      more: false,
    });
  });

  it("narrows to titles, to text and to an owner, and reads phrases, NOT and OR", async () => {
    const by = person(MONA);
    expect(await found(by, "q=quokka&in=title")).toEqual(
      expect.arrayContaining(["atlas/Quokka", "ledger/Secret-Quokka"]),
    );
    expect(await found(by, "q=quokka&in=title")).toHaveLength(2);
    expect(await found(by, "q=log&in=text")).toEqual([]);
    expect(await found(by, "q=quokka&owner=KIOSK-CO")).toEqual([
      "ledger/Secret-Quokka",
    ]);
    expect(await found(by, "q=quokka&owner=mona")).toHaveLength(2);
    expect(await found(by, "q=%22quokka+eats%22")).toEqual(["atlas/Quokka"]);
    expect(await found(by, "q=quokka+NOT+eats+NOT+budget")).toEqual([
      "atlas/Log",
    ]);
    expect(await found(by, "q=eats+OR+budget")).toHaveLength(2);
  });

  it("refuses a search with no word in it, a narrowing it doesn't know, and a page past the first 100", async () => {
    for (const [q, status] of [
      ["q=", 422],
      ["q=%21%21", 422],
      ["q=a&in=path", 400],
      ["q=a&page=0", 400],
      ["q=a&page=11", 422],
    ] as const)
      expect((await ask(person(MONA), q)).status, q).toBe(status);
    expect((await search(person(MONA), "q=quokka&page=10")).pages).toEqual([]);
  });
});
