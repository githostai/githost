// A repository's export: every table classified, the
// snapshot's moment held while writes go on, the people its rows name, and its objects by path,
// all through RepoService as api calls it.
import type { SqlStorageValue } from "@cloudflare/workers-types";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
} from "@cloudflare/workers-types";
import type { Principal } from "@githost/lib/claims";
import { type Migration } from "@githost/lib/migrate";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import { describe, expect, it } from "vitest";
import * as ExportActor from "../src/export/export-actor.ts";
import * as ExportOps from "../src/export/export-ops.ts";
import * as ExportSql from "../src/export/export-sql.ts";
import { EXPORTED, NOT_EXPORTED } from "../src/export/export-tables.ts";
import { HOLD_MS, type Manifest } from "../src/export/export.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import { MIGRATIONS, type RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { writePacksByHand } from "./fixtures/packs.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const OWNER_ID = 11;
const OTHER_ID = 12;

const user = (id: number, login: string): Principal => ({
  kind: "user",
  id,
  login,
  owner: null,
  chain: [],
  token: null,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});
const OWNER = user(OWNER_ID, "acme");
const OTHER = user(OTHER_ID, "other");

let next = 7100;

const domain = (repoId: number): DurableObjectStub<RepoDomain> =>
  env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;

function sql<T>(
  repoId: number,
  f: (s: DurableObjectState["storage"]["sql"]) => T,
): Promise<T> {
  return runInDurableObject(
    domain(repoId),
    (_: RepoDomain, state: DurableObjectState) =>
      state.storage.transactionSync(() => f(state.storage.sql)),
  );
}

/** A repository of acme's, constructed and in the directory. */
async function repository(
  visibility: Repo.Visibility,
): Promise<{ name: string; repoId: number }> {
  const repoId = next++;
  const name = "export-" + String(repoId);
  await addRepo(env.directory, {
    ownerId: OWNER_ID,
    owner: "acme",
    repoId,
    name,
  });
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await domain(repoId).fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + construct },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER_ID,
      tenantId: OWNER_ID,
      name,
      visibility,
    }),
  });
  expect(made.status).toBe(201);
  return { name, repoId };
}

/** api's S(api, export) on `who`'s seal. */
async function exportClaim(who: Principal): Promise<string> {
  return testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: {
      kind: "service",
      purpose: "export",
      on: await testSeal({ iss: "auth", key: TEST_KEYS.authPrivate, sub: who }),
    },
  });
}

/** RepoService's /export/acme/:name + `path`, as api calls it. */
async function call(
  name: string,
  method: string,
  path: string,
  who: Principal = OWNER,
): Promise<Response> {
  return handleRepoService(
    new Request("https://repo/export/acme/" + name + path, {
      method,
      headers: { authorization: "Bearer " + (await exportClaim(who)) },
    }),
    env,
  );
}

async function body<T>(res: Response, status = 200): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(status);
  return res.json<T>();
}

describe("export: the tables", () => {
  it("classifies every table the migrations make, and names only columns and tables there are", async () => {
    const r = await repository("private");
    const found = await sql(r.repoId, (s) => ({
      unclassified: ExportSql.unclassified(s),
      tables: s
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        )
        .toArray()
        .map((t) => t.name),
      columns: Object.fromEntries(
        ExportSql.userTables(s).map((t) => [
          t.name,
          s
            .exec<{ name: string }>(
              "SELECT name FROM pragma_table_info(?)",
              t.name,
            )
            .toArray()
            .map((c) => c.name),
        ]),
      ),
    }));
    expect(found.unclassified).toEqual([]);
    // Nothing classified that isn't a table: a dropped one leaves no stale entry.
    expect(
      [...Object.keys(EXPORTED), ...Object.keys(NOT_EXPORTED)].filter(
        (t) => !found.tables.includes(t),
      ),
    ).toEqual([]);
    expect(Object.keys(EXPORTED).filter((t) => t in NOT_EXPORTED)).toEqual([]);
    // Every id column an exported table declares is one of its columns.
    expect(
      Object.entries(EXPORTED).flatMap(([t, ids]) =>
        Object.keys(ids)
          .filter((c) => !(found.columns[t] ?? []).includes(c))
          .map((c) => t + "." + c),
      ),
    ).toEqual([]);
  });
});

/** `context` whose SQL counts the rows its statements read and write. */
function counted(context: Repo.Context): {
  readonly context: Repo.Context;
  readonly rows: () => Rows;
} {
  const cursors: { readonly rowsRead: number; readonly rowsWritten: number }[] =
    [];
  const bound = (target: object, name: string | symbol): unknown => {
    const value: unknown = Reflect.get(target, name, target);
    return typeof value === "function" ? value.bind(target) : value;
  };
  const sql = new Proxy(context.sql, {
    get: (target, name) =>
      name === "exec"
        ? (query: string, ...args: SqlStorageValue[]) => {
            const cursor = target.exec(query, ...args);
            cursors.push(cursor);
            return cursor;
          }
        : bound(target, name),
  });
  const storage = new Proxy(context.storage, {
    get: (target, name) => (name === "sql" ? sql : bound(target, name)),
  });
  return {
    context: { ...context, sql, storage },
    rows: () => ({
      read: cursors.reduce((n, c) => n + c.rowsRead, 0),
      written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
    }),
  };
}

interface Rows {
  readonly read: number;
  readonly written: number;
}

/** Hold what a queued job did to the rows it declares. */
function within(type: ExportActor.Message["type"], did: Rows): void {
  const most = ExportActor.policies[type].rows;
  if (most === undefined) throw new Error(`${type} declares no rows`);
  expect(did.read).toBeLessThanOrEqual(most.read);
  expect(did.written).toBeLessThanOrEqual(most.written);
}

describe("RepoService /export", () => {
  it("drops an export its client left within export/expire's rows, its packs and people with it", async () => {
    const r = await repository("private");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    await runInDurableObject(domain(r.repoId), (instance: RepoDomain) => {
      const context = instance.initContext(reads(env.directory));
      if (context === undefined) throw new Error("not constructed");
      for (let i = 0; i < 1_000; i++) {
        context.sql.exec(
          "INSERT INTO export_pins (key) VALUES (?)",
          `p${String(i)}`,
        );
        context.sql.exec(
          "INSERT INTO pack_garbage (key, at) VALUES (?, 1)",
          `p${String(i)}`,
        );
        context.sql.exec(
          "INSERT OR IGNORE INTO export_people (account_id) VALUES (?)",
          1_000 + i,
        );
      }
      context.sql.exec("UPDATE exports SET until = 1");
      const meter = counted(context);
      ExportOps.expire(meter.context, m.id);
      within("export/expire", meter.rows());
      for (const t of ["exports", "export_pins", "export_people"])
        expect(
          context.sql.exec(`SELECT 1 FROM ${t} LIMIT 1`).toArray(),
        ).toEqual([]);
    });
  });

  it("leaves out a table the classification doesn't name, and says so, and exports the rest", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec("CREATE TABLE stray_notes (id INTEGER PRIMARY KEY, note TEXT)");
      s.exec("INSERT INTO stray_notes (note) VALUES ('a'), ('b')");
      s.exec(
        "CREATE TABLE stray_links (a TEXT PRIMARY KEY, b TEXT) WITHOUT ROWID",
      );
    });
    // And an id column the classification names that this table lacks.
    await sql(r.repoId, (s) => {
      s.exec("ALTER TABLE kept_removals RENAME COLUMN owner_id TO was_owner");
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const short = m.tables.find((t) => t.name === "kept_removals");
    expect(short?.ids).toEqual({ account_id: "account" });
    expect(short?.missing_ids).toEqual(["owner_id"]);
    expect(
      m.tables.filter((t) => t.missing_ids !== undefined).map((t) => t.name),
    ).toEqual(["kept_removals"]);
    expect(m.unlisted).toEqual({ stray_links: 0, stray_notes: 2 });
    expect(m.tables.map((t) => t.name)).not.toContain("stray_notes");
    expect(
      (await call(r.name, "GET", `/${m.id}/tables/stray_notes`)).status,
    ).toBe(404);
    expect(m.tables.length).toBeGreaterThan(50);
    for (const t of m.tables) {
      const page = await body<{ rows: unknown[] }>(
        await call(r.name, "GET", `/${m.id}/tables/${t.name}`),
      );
      expect(page.rows.length, t.name).toBe(t.rows);
    }
    // The live table keeps its rows: left out of the copy, never touched.
    expect(
      await sql(
        r.repoId,
        (s) =>
          s.exec<{ n: number }>("SELECT COUNT(*) AS n FROM stray_notes").one()
            .n,
      ),
    ).toBe(2);
  });

  it("never copies what each agent spent on each issue here (program #389)", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO costs (subject, agent_id, budget_id, owner_id, micro_usd, at) VALUES ('#1', ?, 1, 1, 4200000, 1)",
        OTHER_ID,
      );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    expect(m.tables.map((t) => t.name)).not.toContain("costs");
    const res = await call(r.name, "GET", `/${m.id}/tables/costs`);
    expect(res.status).toBe(404);
  });

  it("never copies how far a purge got, so a copy never resumes another run's purge (#495)", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec("INSERT INTO object_purge (id, done) VALUES (1, 2)");
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    expect(m.tables.map((t) => t.name)).not.toContain("object_purge");
    const res = await call(r.name, "GET", `/${m.id}/tables/object_purge`);
    expect(res.status).toBe(404);
  });

  it("snapshots a moment: rows changed, removed or added after it are paged as they were", async () => {
    const r = await repository("private");
    const pack = "r" + String(r.repoId) + "/1-x.pack";
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/dev', ?, NULL)",
        A,
      );
      s.exec(
        "INSERT INTO watches (account_id, watch_id, ref, paths, created_at, updated_at) VALUES (?, 'w1', 'main', '[]', 1, 1)",
        OWNER_ID,
      );
      writePacksByHand(
        s,
        "INSERT INTO packs (key, objects, bytes, agent, at) VALUES (?, 3, 4, 'git/2.50', 1)",
        pack,
      );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    expect(m).toMatchObject({
      format: 2,
      repo: { full_name: "acme/" + r.name, visibility: "private" },
      packs: [{ key: "{key}/1-x.pack", r2: pack, bytes: 4, objects: 3 }],
      prefixes: [
        "ci/{key}/logs/",
        "releases/{id}/",
        "images/{id}/",
        "{key}/events/",
      ],
    });
    expect(m.tables[0]?.name).toBe("people");
    expect(m.tables.find((t) => t.name === "refs")?.rows).toBe(2);
    // Writes go on: an upsert, an update, a delete and inserts, on a rowid table and a copied one.
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid",
        B,
      );
      s.exec("DELETE FROM refs WHERE name = 'refs/heads/dev'");
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/new', ?, NULL)",
        B,
      );
      s.exec("DELETE FROM watches WHERE watch_id = 'w1'");
      s.exec(
        "INSERT INTO watches (account_id, watch_id, ref, paths, created_at, updated_at) VALUES (?, 'w2', 'main', '[]', 2, 2)",
        OTHER_ID,
      );
    });
    type Page = { columns: string[]; rows: unknown[][]; next: number | null };
    const page = async (table: string): Promise<Page> =>
      body<Page>(await call(r.name, "GET", `/${m.id}/tables/${table}`));
    const refs = await page("refs");
    expect(refs.columns).toEqual(["name", "oid", "peeled"]);
    expect(refs.rows).toEqual(
      expect.arrayContaining([
        ["refs/heads/main", A, null],
        ["refs/heads/dev", A, null],
      ]),
    );
    expect(refs.rows).toHaveLength(2);
    expect(refs.next).toBeNull();
    expect((await page("watches")).rows).toEqual([
      [OWNER_ID, "w1", "main", "[]", 1, 1, null, null, null],
    ]);
    // Who the rows name, with their logins, first.
    expect(await page("people")).toEqual({
      columns: ["id", "login"],
      rows: [[OWNER_ID, "acme"]],
      next: null,
      people: [],
    });
    // The live tables are as written.
    expect(
      await sql(r.repoId, (s) =>
        s.exec("SELECT name, oid FROM refs ORDER BY name").toArray(),
      ),
    ).toEqual([
      { name: "refs/heads/main", oid: B },
      { name: "refs/heads/new", oid: B },
    ]);
    // A page starts after a whole row number; a table not in the export is 404.
    expect(
      (await call(r.name, "GET", `/${m.id}/tables/refs?after=-1`)).status,
    ).toBe(400);
    expect(
      (await call(r.name, "GET", `/${m.id}/tables/refs?after=1.5`)).status,
    ).toBe(400);
    expect((await call(r.name, "GET", `/${m.id}/tables/stored`)).status).toBe(
      404,
    );
    // Its packs stay out of collection while it's open, and are collectable once it ends.
    const collectable = (): Promise<string[]> =>
      sql(r.repoId, (s) => {
        PacksSql.insertGarbage(s, pack, "test", 0);
        writePacksByHand(s, "DELETE FROM packs WHERE key = ?", pack);
        return PacksSql.selectCollectable(s, Date.now(), 10);
      });
    expect(await collectable()).toEqual([]);
    expect((await call(r.name, "DELETE", "/" + m.id)).status).toBe(204);
    // Unpinned, it's collectable once a grace from the unpin has passed, however long it was
    // garbage before: a download begun under the snapshot has the grace to finish.
    const after = (dt: number): Promise<string[]> =>
      sql(r.repoId, (s) => PacksSql.selectCollectable(s, Date.now() + dt, 10));
    expect(await after(0)).toEqual([]);
    expect(await after(PacksSql.COLLECT_GRACE_MS + 1000)).toEqual([pack]);
    // An export that's gone is 404, and its triggers and saved rows went with it.
    expect(
      await body(await call(r.name, "GET", "/" + m.id), 404),
    ).toMatchObject({ message: "no such export: it may have expired" });
    expect(
      await sql(r.repoId, (s) =>
        s
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\'",
          )
          .toArray(),
      ),
    ).toEqual([]);
  });

  it("a migration that adds a column and fills it runs under an open snapshot, which an export goes on reading as it was", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    // A deploy mid-backup (githost.ai, 2026-12-17: issues/21 dropped githost/githost's snapshot
    // mid-download). The fill fires the snapshot's trigger inside the migration.
    const backfill: Migration = {
      aspect: "later",
      version: 1,
      name: "backfill",
      sql: "ALTER TABLE refs ADD COLUMN later INTEGER; UPDATE refs SET later = 1;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, backfill]);
      },
    );
    // Writes go on after it, and the page still reads the moment, with the moment's columns.
    await sql(r.repoId, (s) => {
      s.exec("UPDATE refs SET oid = ?, later = 2", B);
      s.exec("UPDATE repo SET pushed_at = 2");
    });
    type Page = { columns: string[]; rows: unknown[][] };
    const refs = await body<Page>(
      await call(r.name, "GET", `/${m.id}/tables/refs`),
    );
    expect(refs).toMatchObject({
      columns: ["name", "oid", "peeled"],
      rows: [["refs/heads/main", A, null]],
    });
  });

  it("a migration that drops a column the snapshot copies drops the snapshot, and migrates", async () => {
    const r = await repository("private");
    const extra: Migration = {
      aspect: "later",
      version: 1,
      name: "extra",
      sql: "ALTER TABLE refs ADD COLUMN later INTEGER;",
    };
    const gone: Migration = {
      aspect: "later",
      version: 2,
      name: "gone",
      sql: "ALTER TABLE refs DROP COLUMN later;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, extra]);
      },
    );
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, extra, gone]);
      },
    );
    expect(
      await sql(r.repoId, (s) => ({
        columns: s
          .exec<{ name: string }>("SELECT name FROM pragma_table_info('refs')")
          .toArray()
          .map((c) => c.name),
        left: s
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\'",
          )
          .toArray(),
      })),
    ).toEqual({ columns: ["name", "oid", "peeled"], left: [] });
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
  });

  it("a migration that renames a column the snapshot holds leaves it short: it's dropped after", async () => {
    const r = await repository("private");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const renamed: Migration = {
      aspect: "later",
      version: 1,
      name: "renamed",
      sql: "ALTER TABLE refs RENAME COLUMN peeled TO peeled_oid;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, renamed]);
      },
    );
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO refs (name, oid, peeled_oid) VALUES ('refs/heads/x', ?, NULL)",
        A,
      );
      s.exec("UPDATE refs SET oid = ?", B);
    });
  });

  it("a migration that rebuilds a table the snapshot holds drops it: its rowids may be others now", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      for (const n of ["a", "b", "c"])
        s.exec(
          "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL)",
          "refs/heads/" + n,
          A,
        );
      s.exec("DELETE FROM refs WHERE name = 'refs/heads/a'");
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    // The copy renumbers: b and c take rowids 1 and 2, where the moment had 2 and 3.
    const rebuilt: Migration = {
      aspect: "later",
      version: 1,
      name: "rebuilt",
      sql:
        "CREATE TABLE refs_new (name TEXT PRIMARY KEY, oid TEXT NOT NULL, peeled TEXT);" +
        "INSERT INTO refs_new (name, oid, peeled) SELECT name, oid, peeled FROM refs ORDER BY rowid;" +
        "DROP TABLE refs; ALTER TABLE refs_new RENAME TO refs;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, rebuilt]);
      },
    );
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
    expect(
      await sql(r.repoId, (s) =>
        s
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\'",
          )
          .toArray(),
      ),
    ).toEqual([]);
  });

  it("a rebuild that renames the table away first drops the snapshot, even with the old one left: its triggers went with it", async () => {
    const r = await repository("private");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const away: Migration = {
      aspect: "later",
      version: 1,
      name: "away",
      sql:
        "ALTER TABLE refs RENAME TO refs_old;" +
        "CREATE TABLE refs (name TEXT PRIMARY KEY, oid TEXT NOT NULL, peeled TEXT);" +
        "INSERT INTO refs (name, oid, peeled) SELECT name, oid, peeled FROM refs_old;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, away]);
      },
    );
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
  });

  it("a snapshot under the current migrations is kept by a wake", async () => {
    const r = await repository("private");
    const kept = await body<Manifest>(await call(r.name, "POST", ""), 201);
    await runInDurableObject(domain(r.repoId), (instance: RepoDomain) => {
      instance.context = undefined;
      instance.initContext(reads(env.directory));
    });
    expect((await call(r.name, "GET", "/" + kept.id)).status).toBe(200);
  });

  it("pages a large table whole, each page valid JSON, cut by rows and by bytes, with writes going on (r112, 2026-12-17)", async () => {
    const r = await repository("private");
    const ROWS = 12_000;
    const oid = (i: number): string => i.toString(16).padStart(40, "0");
    // Half small rows, half carrying ~2 KB of text that JSON has to escape: quotes, backslashes, control
    // characters, multi-byte and astral characters, so pages are cut by PAGE_BYTES as well as PAGE_ROWS.
    const awkward = '"\\\n\t\u0000é漢字🙂,null,'.repeat(80);
    await sql(r.repoId, (s) => {
      for (let i = 1; i <= ROWS; i++)
        s.exec(
          "INSERT INTO commit_pushes (oid, agent_id, seq, at, session, ref, act) VALUES (?, ?, ?, ?, ?, ?, 0)",
          oid(i),
          i % 3 === 0 ? null : i,
          i,
          i * 1000,
          i % 2 === 0 ? null : "a" + String(i),
          i > ROWS / 2 ? awkward + String(i) : null,
        );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    expect(m.tables.find((t) => t.name === "commit_pushes")?.rows).toBe(ROWS);
    // After the moment: a change to a row ahead of every page, one removed, one added.
    await sql(r.repoId, (s) => {
      s.exec(
        "UPDATE commit_pushes SET session = 'changed' WHERE oid = ?",
        oid(ROWS - 1),
      );
      s.exec("DELETE FROM commit_pushes WHERE oid = ?", oid(ROWS - 2));
      s.exec(
        "INSERT INTO commit_pushes (oid, seq, at, act) VALUES (?, 0, 0, 0)",
        oid(ROWS + 1),
      );
    });
    type Page = { columns: string[]; rows: unknown[][]; next: number | null };
    const seen: string[] = [];
    let pages = 0;
    let after: number | null = 0;
    while (after !== null) {
      const res = await call(
        r.name,
        "GET",
        `/${m.id}/tables/commit_pushes?after=${String(after)}`,
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      // Parsed from the bytes as served, not through res.json().
      const page = JSON.parse(text) as Page;
      expect(page.rows.length).toBeGreaterThan(0);
      for (const row of page.rows) seen.push(String(row[0]));
      if (page.next !== null) expect(page.next).toBeGreaterThan(after);
      after = page.next;
      pages++;
    }
    // Every row of the moment once, in order, as it was: none added after it, the changed and removed ones whole.
    expect(seen).toEqual(Array.from({ length: ROWS }, (_, i) => oid(i + 1)));
    expect(pages).toBeGreaterThan(Math.ceil(ROWS / 5000));
  });

  it("serves every row it counts, in every table: a migration's row at 0 too, which acts has", async () => {
    const r = await repository("private");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const served: Record<string, number> = {};
    for (const t of m.tables) {
      let after: number | null = 0;
      served[t.name] = 0;
      while (after !== null) {
        const page: { rows: unknown[][]; next: number | null } = await body(
          await call(
            r.name,
            "GET",
            `/${m.id}/tables/${t.name}?after=${String(after)}`,
          ),
        );
        served[t.name] = (served[t.name] ?? 0) + page.rows.length;
        after = page.next;
      }
    }
    expect(served).toEqual(
      Object.fromEntries(m.tables.map((t) => [t.name, t.rows])),
    );
    expect(served["acts"]).toBeGreaterThan(0);
  });

  it("counts in people only ids an account can have: every one counted is served (plain-actions, 2026-12-17)", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO watches (account_id, watch_id, ref, paths, created_at, updated_at) VALUES (-5, 'w1', 'main', '[]', 1, 1)",
      );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const people = m.tables.find((t) => t.name === "people");
    const served = await body<{ rows: unknown[][] }>(
      await call(r.name, "GET", `/${m.id}/tables/people`),
    );
    expect(served.rows.length).toBe(people?.rows);
    expect(served.rows.map((row) => row[0])).not.toContain(-5);
  });

  it("names with each page whoever its rows name only inside their JSON, and `people` doesn't list: an assignee, a mention, a comment's readers (#197)", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(
        "INSERT INTO issue_events (number, event, actor_id, at, data) VALUES (1, 'assigned', NULL, 1, ?)",
        JSON.stringify({ assignee: 7101, nested: { reviewer: 7102 } }),
      );
      s.exec(
        "INSERT INTO issue_events (number, event, actor_id, at, data) VALUES (1, 'mentioned', NULL, 2, ?)",
        // A list under an account's key; a number under any other key isn't anybody.
        JSON.stringify({ mentions: [7103], count: 7199 }),
      );
      s.exec(
        "INSERT INTO issue_comments (number, author_id, author_relation, body, created_at, reach) VALUES (1, 0, 'none', 'x', 1, ?)",
        JSON.stringify({ "7104": "now" }),
      );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    type Named = { rows: unknown[][]; people: [number, string | null][] };
    const listed = (
      await body<Named>(await call(r.name, "GET", `/${m.id}/tables/people`))
    ).rows.map((row) => row[0]);
    const named: number[] = [];
    for (const t of ["issue_events", "issue_comments"]) {
      const page = await body<Named>(
        await call(r.name, "GET", `/${m.id}/tables/${t}`),
      );
      named.push(...page.people.map(([id]) => id));
      // Nobody here has these ids: a login of null.
      for (const [, login] of page.people) expect(login).toBeNull();
    }
    expect(named.toSorted((a, b) => a - b)).toEqual([7101, 7102, 7103, 7104]);
    for (const id of named) expect(listed).not.toContain(id);
  });

  it("ends a page before its JSON names more than PEOPLE_PAGE people `people` doesn't list, and the next page has the rest (#197)", async () => {
    const r = await repository("private");
    const many = 600;
    await sql(r.repoId, (s) => {
      for (let i = 0; i < many; i++)
        s.exec(
          "INSERT INTO issue_events (number, event, actor_id, at, data) VALUES (1, 'assigned', NULL, ?, ?)",
          i,
          JSON.stringify({ assignee: 8000 + i }),
        );
    });
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    type Named = {
      rows: unknown[][];
      next: number | null;
      people: [number, string | null][];
    };
    const named: number[] = [];
    let rows = 0;
    let pages = 0;
    let after = 0;
    for (;;) {
      const page = await body<Named>(
        await call(
          r.name,
          "GET",
          `/${m.id}/tables/issue_events?after=${after}`,
        ),
      );
      pages++;
      expect(page.people.length).toBeLessThanOrEqual(500);
      named.push(...page.people.map(([id]) => id));
      rows += page.rows.length;
      if (page.next === null) break;
      after = page.next;
    }
    expect(pages).toBeGreaterThan(1);
    expect(rows).toBe(m.tables.find((t) => t.name === "issue_events")?.rows);
    expect(new Set(named).size).toBe(many);
  });

  it("holds a snapshot while its client reads, and drops it HOLD_MS after the last read: a dead client frees the repository", async () => {
    const r = await repository("private");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    const until = (): Promise<number | undefined> =>
      sql(
        r.repoId,
        (s) =>
          s
            .exec<{ u: number }>(
              "SELECT until AS u FROM exports WHERE export_id = ?",
              m.id,
            )
            .toArray()
            .at(0)?.u,
      );
    const expireNow = (): Promise<void> =>
      runInDurableObject(domain(r.repoId), (instance: RepoDomain) => {
        const context = instance.initContext(reads(env.directory));
        if (context === undefined) throw new Error("no repository");
        ExportOps.expire(context, m.id);
      });
    const waiting = (): Promise<number[]> =>
      sql(r.repoId, (s) =>
        s
          .exec<{ at: number }>(
            "SELECT scheduled AS at FROM actor_queue WHERE type = 'export/expire' ORDER BY scheduled",
          )
          .toArray()
          .map((q) => q.at),
      );
    // A start holds it HOLD_MS, not a day, with one expire waiting at its end.
    const started = (await until()) ?? 0;
    expect(started - Date.now()).toBeLessThanOrEqual(HOLD_MS);
    expect(started - Date.now()).toBeGreaterThan(HOLD_MS - 60_000);
    expect(await waiting()).toEqual([started]);
    // A read holds it again: the manifest (which every object read starts with), a page.
    await sql(r.repoId, (s) =>
      s.exec("UPDATE exports SET until = ? WHERE export_id = ?", 1, m.id),
    );
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(200);
    const read = (await until()) ?? 0;
    expect(read).toBeGreaterThan(Date.now() + HOLD_MS - 60_000);
    await sql(r.repoId, (s) =>
      s.exec("UPDATE exports SET until = ? WHERE export_id = ?", 1, m.id),
    );
    expect(
      (await call(r.name, "GET", `/${m.id}/tables/refs?after=0`)).status,
    ).toBe(200);
    expect((await until()) ?? 0).toBeGreaterThan(Date.now() + HOLD_MS - 60_000);
    // The expire at a hold that a read moved on keeps it, and looks again at the new end.
    await sql(r.repoId, (s) => s.exec("DELETE FROM actor_queue"));
    await expireNow();
    const held = (await until()) ?? 0;
    expect(await waiting()).toEqual([held]);
    // Its client stops reading: past its hold, the expire drops it, and the repository's writes
    // go on whatever a deploy did to its tables meanwhile.
    await sql(r.repoId, (s) =>
      s.exec("UPDATE exports SET until = ? WHERE export_id = ?", 1, m.id),
    );
    await expireNow();
    expect(await until()).toBeUndefined();
    expect(
      await sql(r.repoId, (s) => {
        s.exec("ALTER TABLE repo ADD COLUMN later INTEGER");
        s.exec("UPDATE repo SET pushed_at = 3");
        return s
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\'",
          )
          .toArray();
      }),
    ).toEqual([]);
    expect((await call(r.name, "GET", "/" + m.id)).status).toBe(404);
  });

  it("lists and serves its objects by path, and no path outside them", async () => {
    const r = await repository("private");
    const key = "r" + String(r.repoId);
    await sql(r.repoId, (s) => {
      writePacksByHand(
        s,
        "INSERT INTO packs (key, objects, bytes, agent, at) VALUES (?, 1, 4, 'git/2.50', 1)",
        key + "/1-x.pack",
      );
    });
    await env.packs.put("packs/" + key + "/1-x.pack", "PACK");
    await env.packs.put("ci/" + key + "/logs/5", "a log");
    await env.packs.put("ci/" + key + "/logs-zip/5/1", "derived");
    const image = crypto.randomUUID();
    await env.packs.put("images/" + String(r.repoId) + "/" + image, "IMG");
    const m = await body<Manifest>(await call(r.name, "POST", ""), 201);
    expect(
      await body(await call(r.name, "GET", `/${m.id}/objects?prefix=0`)),
    ).toEqual({
      objects: [{ path: "ci/{key}/logs/5", size: 5 }],
      cursor: null,
    });
    expect(
      await body(await call(r.name, "GET", `/${m.id}/objects?prefix=1`)),
    ).toEqual({ objects: [], cursor: null });
    expect(
      await body(await call(r.name, "GET", `/${m.id}/objects?prefix=2`)),
    ).toEqual({
      objects: [{ path: "images/{id}/" + image, size: 3 }],
      cursor: null,
    });
    expect(
      await body(await call(r.name, "GET", `/${m.id}/objects?prefix=3`)),
    ).toEqual({ objects: [], cursor: null });
    expect(
      (await call(r.name, "GET", `/${m.id}/objects?prefix=4`)).status,
    ).toBe(400);
    const object = (path: string): Promise<Response> =>
      call(r.name, "GET", `/${m.id}/object?path=${encodeURIComponent(path)}`);
    expect(await (await object("packs/{key}/1-x.pack")).text()).toBe("PACK");
    expect(await (await object("ci/{key}/logs/5")).text()).toBe("a log");
    expect(await (await object("images/{id}/" + image)).text()).toBe("IMG");
    for (const outside of [
      "packs/{key}/other.pack",
      "ci/{key}/logs/",
      "ci/{key}/logs/../../r1/logs/5",
      "ci/{key}/logs//5",
      "ci/{key}/logs-zip/5/1",
      "packs/r1/1-x.pack",
    ])
      expect((await object(outside)).status, outside).toBe(400);
    expect((await object("ci/{key}/logs/6")).status).toBe(404);
  });

  it("is the repository's admins' alone", async () => {
    const r = await repository("private");
    expect((await call(r.name, "POST", "", OTHER)).status).toBe(404);
    // Public: someone who reads it isn't told the admin's routes are there.
    const pub = await repository("public");
    expect((await call(pub.name, "POST", "", OTHER)).status).toBe(404);
    const m = await body<Manifest>(await call(pub.name, "POST", ""), 201);
    expect((await call(pub.name, "GET", "/" + m.id, OTHER)).status).toBe(404);
    expect(
      (await call(pub.name, "GET", `/${m.id}/tables/refs`, OTHER)).status,
    ).toBe(404);
    expect(
      (await call(pub.name, "GET", `/${m.id}/objects?prefix=0`, OTHER)).status,
    ).toBe(404);
  });

  it("takes a site administrator's export on S(api, admin), with no role here; that claim on a seal isn't this door", async () => {
    // api has asked auth that OTHER is a site administrator; OTHER holds no role on either.
    const forAdmin = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "admin", for: OTHER_ID },
    });
    const as = (claim: string, extra: Record<string, string> = {}) => ({
      authorization: "Bearer " + claim,
      ...extra,
    });
    const src = await repository("private");
    const m = await body<Manifest>(
      await handleRepoService(
        new Request("https://repo/export/acme/" + src.name, {
          method: "POST",
          headers: as(forAdmin),
        }),
        env,
      ),
      201,
    );
    expect(m.repo.id).toBe(src.repoId);
    // The same purpose acting on someone's seal decides nothing for them: refused, not their role.
    const onSeal = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: {
        kind: "service",
        purpose: "admin",
        on: await testSeal({
          iss: "auth",
          key: TEST_KEYS.authPrivate,
          sub: OTHER,
        }),
      },
    });
    const refused = await handleRepoService(
      new Request("https://repo/export/acme/" + src.name, {
        method: "POST",
        headers: as(onSeal),
      }),
      env,
    );
    expect(refused.status).toBe(403);
  });
});

describe("a table the classification doesn't name", () => {
  it("goes along in the operator's export as it was, marked", async () => {
    const forAdmin = await testSeal({
      iss: "api",
      key: TEST_KEYS.apiPrivate,
      sub: { kind: "service", purpose: "admin", for: OTHER_ID },
    });
    const asAdmin = (method: string, path: string, value?: unknown) => {
      const bytes =
        value === undefined
          ? undefined
          : new TextEncoder().encode(JSON.stringify(value));
      return handleRepoService(
        new Request("https://repo" + path, {
          method,
          headers: {
            authorization: "Bearer " + forAdmin,
            ...(bytes === undefined
              ? {}
              : { "content-length": String(bytes.length) }),
          },
          ...(bytes === undefined ? {} : { body: bytes }),
        }),
        env,
      );
    };
    const src = await repository("private");
    await sql(src.repoId, (s) => {
      s.exec("CREATE TABLE stray_notes (id INTEGER PRIMARY KEY, note TEXT)");
      s.exec("INSERT INTO stray_notes VALUES (0, 'z'), (1, 'a'), (2, 'b')");
      s.exec(
        "CREATE TABLE stray_links (a TEXT PRIMARY KEY, b TEXT) WITHOUT ROWID",
      );
      s.exec("INSERT INTO stray_links VALUES ('k', 'v')");
      s.exec("CREATE VIRTUAL TABLE stray_fts USING fts5(body)");
      s.exec("INSERT INTO stray_fts (body) VALUES ('words')");
    });
    const at = "/export/acme/" + src.name;
    const m = await body<Manifest>(await asAdmin("POST", at), 201);
    const marked = m.tables.filter((t) => t.unknown === true);
    expect(marked.map((t) => [t.name, t.rows, t.ids])).toEqual([
      ["stray_links", 1, {}],
      ["stray_notes", 3, {}],
    ]);
    // The search index and the tables SQLite keeps it in: left out, and named.
    expect(Object.keys(m.unlisted)).toContain("stray_fts");
    expect(
      Object.keys(m.unlisted).every((t) => t.startsWith("stray_fts")),
    ).toBe(true);
    // Writes go on, the index's too, and the page is the moment's.
    await sql(src.repoId, (s) => {
      s.exec("UPDATE stray_notes SET note = 'changed' WHERE id = 1");
      s.exec("DELETE FROM stray_notes WHERE id = 2");
      s.exec("INSERT INTO stray_notes VALUES (3, 'later')");
      s.exec("INSERT INTO stray_fts (body) VALUES ('more')");
    });
    const rows = async (t: string) =>
      (
        await body<{ rows: unknown[][] }>(
          await asAdmin("GET", `${at}/${m.id}/tables/${t}`),
        )
      ).rows;
    expect(await rows("stray_notes")).toEqual([
      [0, "z"],
      [1, "a"],
      [2, "b"],
    ]);
    expect(await rows("stray_links")).toEqual([["k", "v"]]);
  });
});

describe("a deleted repository that can still be undeleted (githost#197)", () => {
  const DAY = 86_400_000;

  /** api's S(api, admin) for a site administrator with no role here. */
  const asAdmin = async (
    name: string,
    method: string,
    path: string,
  ): Promise<Response> =>
    handleRepoService(
      new Request("https://repo/export/acme/" + name + path, {
        method,
        headers: {
          authorization:
            "Bearer " +
            (await testSeal({
              iss: "api",
              key: TEST_KEYS.apiPrivate,
              sub: { kind: "service", purpose: "admin", for: OTHER_ID },
            })),
        },
      }),
      env,
    );

  /** One of acme's, deleted by acme ten days ago, in the directory too. */
  const deleted = async (): Promise<{ name: string; repoId: number }> => {
    const r = await repository("private");
    const gone = await domain(r.repoId).fetch("https://repo/", {
      method: "DELETE",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: OWNER,
          })),
      },
    });
    expect(gone.status, await gone.text()).toBe(204);
    await sql(r.repoId, (s) => {
      s.exec(
        "UPDATE repo_deletion SET started_at = started_at - ?, restorable_until = restorable_until - ?, marked = 1, drained = 1, uncounted = 1",
        10 * DAY,
        10 * DAY,
      );
    });
    await env.directory
      .prepare("UPDATE repos SET state = 'deleted' WHERE id = ?")
      .bind(r.repoId)
      .run();
    return r;
  };

  it("is a site administrator's to export, with when, by whom and how long it has left, and nobody else's", async () => {
    const src = await deleted();
    expect((await call(src.name, "POST", "")).status).toBe(404);
    const m = await body<Manifest>(await asAdmin(src.name, "POST", ""), 201);
    expect(m.deleted?.by).toBe("acme");
    expect(m.deleted?.by_id).toBe(OWNER_ID);
    const left = m.deleted?.left_ms ?? 0;
    expect(left).toBeGreaterThan(RESTORE_WINDOW_MS - 10 * DAY - 600_000);
    expect(left).toBeLessThanOrEqual(RESTORE_WINDOW_MS - 10 * DAY);
    // One that's there says so.
    const there = await repository("private");
    expect(
      (await body<Manifest>(await asAdmin(there.name, "POST", ""), 201))
        .deleted,
    ).toBe(null);
    // Being deleted for good, it's no one's.
    const purged = await domain(src.repoId).fetch("https://repo/purge", {
      method: "POST",
      headers: {
        authorization:
          "Bearer " +
          (await testSeal({
            iss: "auth",
            key: TEST_KEYS.authPrivate,
            sub: OWNER,
          })),
      },
    });
    expect(purged.status, await purged.text()).toBe(202);
    expect((await asAdmin(src.name, "POST", "")).status).toBe(404);
  });
});
