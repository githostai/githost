// A repository's export: every table classified, the
// snapshot's moment held while writes go on, the people its rows name, and its objects by path,
// all through RepoService as api calls it.
import type { SqlStorageValue } from "@cloudflare/workers-types";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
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
import {
  HOLD_MS,
  type Manifest,
  type Preparing,
} from "../src/export/export.ts";
import * as PacksSql from "../src/packs/packs-sql.ts";
import { MIGRATIONS, type RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { handleRepoService } from "../src/service.ts";
import { addRepo } from "./directory.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import { writePacksByHand } from "./fixtures/packs.ts";
import { declared, ownRowsOf, type RowsUsed } from "./rows-of.ts";
import { EXPORT_OBJECT_ROUTES, STEP_ROWS } from "../src/export/export-table.ts";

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

/**
 * An export started, as `pnpm data` waits for it: answered `status` (201 with its manifest at once, or
 * 202 while it counts its rows), then the object's alarms run, and its manifest read, until it's there.
 */
async function begun(
  r: { name: string; repoId: number },
  status: 201 | 202 = 201,
  ask: (method: string, path: string) => Promise<Response> = (method, path) =>
    call(r.name, method, path),
): Promise<Manifest> {
  const started = await body<Manifest | Preparing>(
    await ask("POST", ""),
    status,
  );
  let m = started;
  for (let i = 0; i < 100 && "preparing" in m; i++) {
    expect(
      (await ask("GET", `/${m.id}/tables/refs`)).status,
      "no page until it's prepared",
    ).toBe(409);
    await runDurableObjectAlarm(domain(r.repoId));
    const res = await ask("GET", "/" + m.id);
    m = await res.json<Manifest | Preparing>();
    expect(res.status).toBe("preparing" in m ? 202 : 200);
  }
  if ("preparing" in m) throw new Error("never prepared");
  return m;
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
      const inSchema = (like: string): number =>
        context.sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM sqlite_master WHERE name LIKE ? ESCAPE '\\'",
            like,
          )
          .one().n;
      const [all, own] = [inSchema("%"), inSchema("\\_x\\_%")];
      const meter = counted(context);
      ExportOps.expire(meter.context, m.id);
      within("export/expire", meter.rows());
      // The schema once for each of the export's own, and nothing that grows with the repository: a scan of these
      // 1,000 pins for each drop would be 435,000 more.
      expect(meter.rows().read).toBeLessThanOrEqual(own * all);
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
        "lfs/{key}/",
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
    type Page = { columns: string[]; rows: unknown[][]; next: string | null };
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
    // More rows than the start counts: it answers that it's preparing, and export/prepare finishes.
    const m = await begun(r, 202);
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
    type Page = { columns: string[]; rows: unknown[][]; next: string | null };
    const seen: string[] = [];
    let pages = 0;
    let after: string | null = "0";
    while (after !== null) {
      const res = await call(
        r.name,
        "GET",
        `/${m.id}/tables/commit_pushes?after=${after}`,
      );
      expect(res.status).toBe(200);
      const text = await res.text();
      // Parsed from the bytes as served, not through res.json().
      const page = JSON.parse(text) as Page;
      expect(page.rows.length).toBeGreaterThan(0);
      for (const row of page.rows) seen.push(String(row[0]));
      if (page.next !== null)
        expect(Number(page.next)).toBeGreaterThan(Number(after));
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
      let after: string | null = "0";
      served[t.name] = 0;
      while (after !== null) {
        const page: { rows: unknown[][]; next: string | null } = await body(
          await call(
            r.name,
            "GET",
            `/${m.id}/tables/${t.name}?after=${encodeURIComponent(after)}`,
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
      next: string | null;
      people: [number, string | null][];
    };
    const named: number[] = [];
    let rows = 0;
    let pages = 0;
    let after = "0";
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
    await env.packs.put("lfs/" + key + "/" + image + "/0", "a film");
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
    ).toEqual({
      objects: [{ path: "lfs/{key}/" + image + "/0", size: 6 }],
      cursor: null,
    });
    expect(
      await body(await call(r.name, "GET", `/${m.id}/objects?prefix=4`)),
    ).toEqual({ objects: [], cursor: null });
    expect(
      (await call(r.name, "GET", `/${m.id}/objects?prefix=5`)).status,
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

/** RepoService's /export/acme/:name + `path` for a site administrator (S(api, admin)): it carries a table nobody classified. */
async function asAdmin(
  name: string,
  method: string,
  path: string,
): Promise<Response> {
  const forAdmin = await testSeal({
    iss: "api",
    key: TEST_KEYS.apiPrivate,
    sub: { kind: "service", purpose: "admin", for: OTHER_ID },
  });
  return handleRepoService(
    new Request("https://repo/export/acme/" + name + path, {
      method,
      headers: { authorization: "Bearer " + forAdmin },
    }),
    env,
  );
}

/** Every row of `table` the export serves, page by page from each `next`, and how many pages. */
async function served(
  ask: (method: string, path: string) => Promise<Response>,
  id: string,
  table: string,
): Promise<{ rows: unknown[][]; pages: number }> {
  const rows: unknown[][] = [];
  let pages = 0;
  for (let after: string | null = "0"; after !== null; pages++) {
    const page: { rows: unknown[][]; next: string | null } = await body(
      await ask(
        "GET",
        `/${id}/tables/${table}?after=${encodeURIComponent(after)}`,
      ),
    );
    rows.push(...page.rows);
    after = page.next;
  }
  return { rows, pages };
}

// A table without rowids has no highest rowid to mark the moment by. It was copied whole at the
// start, which read every row of it in the start's one request; its moment is kept by key now.
describe("a table without rowids, its moment kept by key (githost#662)", () => {
  /** A composite key, a unique index besides it, and columns to change. */
  const LINKS =
    "CREATE TABLE k_links (a INTEGER NOT NULL, b TEXT NOT NULL, tag TEXT UNIQUE, note TEXT, PRIMARY KEY (a, b)) WITHOUT ROWID";
  /** The rows at the moment: (1, 'x') to (8, 'x'), each tagged and noted 'was'. */
  const AT_MOMENT = Array.from({ length: 8 }, (_, i) => [
    i + 1,
    "x",
    "t" + String(i + 1),
    "was",
  ]);

  it("pages each key as it was, however it changed since, and every write goes through", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(LINKS);
      for (const [a, b, tag, note] of AT_MOMENT)
        s.exec("INSERT INTO k_links VALUES (?, ?, ?, ?)", a, b, tag, note);
    });
    const ask = (method: string, path: string) => asAdmin(r.name, method, path);
    const m = await begun(r, 201, ask);
    expect(m.tables.find((t) => t.name === "k_links")).toMatchObject({
      rows: 8,
      unknown: true,
    });
    // Each in its own statement, as writers make them.
    const writes = [
      // An update.
      "UPDATE k_links SET note = 'new' WHERE a = 1",
      // A delete.
      "DELETE FROM k_links WHERE a = 2",
      // A delete, and the key put back: its saved row stays the moment's.
      "DELETE FROM k_links WHERE a = 3",
      "INSERT INTO k_links VALUES (3, 'x', 't3', 'back')",
      // REPLACE on the key: no delete trigger fires.
      "INSERT OR REPLACE INTO k_links VALUES (4, 'x', 't4', 'replaced')",
      // REPLACE through the other unique index: (5, 'x') goes, (40, 'y') comes.
      "INSERT OR REPLACE INTO k_links VALUES (40, 'y', 't5', 'stole')",
      // An update that moves a row to a new key.
      "UPDATE k_links SET a = 60 WHERE a = 6",
      // An upsert.
      "INSERT INTO k_links VALUES (7, 'x', 't7', 'up') ON CONFLICT (a, b) DO UPDATE SET note = excluded.note",
      // A row that came after the moment, moved onto a moment row's key by UPDATE OR REPLACE.
      "INSERT INTO k_links VALUES (9, 'x', 't9', 'later')",
      "UPDATE OR REPLACE k_links SET a = 8 WHERE a = 9",
      // A row that came after the moment, changed and gone, and back.
      "INSERT INTO k_links VALUES (10, 'z', 't10', 'later')",
      "UPDATE k_links SET note = 'later still' WHERE a = 10",
      "DELETE FROM k_links WHERE a = 10",
      "INSERT INTO k_links VALUES (10, 'z', 't10', 'again')",
      // And a key that came after the moment, put back by REPLACE.
      "INSERT OR REPLACE INTO k_links VALUES (10, 'z', 't10', 'replaced')",
    ];
    for (const w of writes) await sql(r.repoId, (s) => s.exec(w).toArray());
    expect(
      await sql(r.repoId, (s) =>
        s.exec("SELECT a, b, tag, note FROM k_links ORDER BY a, b").toArray(),
      ),
    ).toEqual([
      { a: 1, b: "x", tag: "t1", note: "new" },
      { a: 3, b: "x", tag: "t3", note: "back" },
      { a: 4, b: "x", tag: "t4", note: "replaced" },
      { a: 7, b: "x", tag: "t7", note: "up" },
      { a: 8, b: "x", tag: "t9", note: "later" },
      { a: 10, b: "z", tag: "t10", note: "replaced" },
      { a: 40, b: "y", tag: "t5", note: "stole" },
      { a: 60, b: "x", tag: "t6", note: "was" },
    ]);
    expect((await served(ask, m.id, "k_links")).rows).toEqual(AT_MOMENT);
    // Ended, it leaves nothing behind on the live table.
    expect((await ask("DELETE", "/" + m.id)).status).toBe(204);
    await sql(r.repoId, (s) => {
      s.exec("INSERT INTO k_links VALUES (11, 'x', 't11', 'after')");
      expect(
        s
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\'",
          )
          .toArray(),
      ).toEqual([]);
    });
  });

  it("compares a key as the table does: one that changes only its case is the same key, saved once", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(
        "CREATE TABLE k_names (name TEXT NOT NULL COLLATE NOCASE, v TEXT, PRIMARY KEY (name)) WITHOUT ROWID",
      );
      s.exec("INSERT INTO k_names VALUES ('Alpha', 'was'), ('beta', 'was')");
    });
    const ask = (method: string, path: string) => asAdmin(r.name, method, path);
    const m = await begun(r, 201, ask);
    // Twice: the second finds the row saved under the key's own collation, and saves nothing.
    for (const w of [
      "UPDATE k_names SET name = 'ALPHA' WHERE name = 'Alpha'",
      "UPDATE k_names SET v = 'now' WHERE name = 'alpha'",
      "UPDATE k_names SET name = 'Beta' WHERE name = 'beta'",
      "DELETE FROM k_names WHERE name = 'BETA'",
    ])
      await sql(r.repoId, (s) => s.exec(w).toArray());
    expect((await served(ask, m.id, "k_names")).rows).toEqual([
      ["Alpha", "was"],
      ["beta", "was"],
    ]);
  });

  it("pages by key past a page, each row once, in key order, with writes going on", async () => {
    const r = await repository("private");
    const ROWS = 12_000;
    await sql(r.repoId, (s) => {
      s.exec(LINKS);
      for (let i = 1; i <= ROWS; i++)
        s.exec(
          "INSERT INTO k_links VALUES (?, ?, ?, 'was')",
          Math.floor(i / 3),
          "b" + String(i % 3),
          "t" + String(i),
        );
    });
    const ask = (method: string, path: string) => asAdmin(r.name, method, path);
    // More rows than the start counts: it answers that it's preparing.
    const m = await begun(r, 202, ask);
    expect(m.tables.find((t) => t.name === "k_links")?.rows).toBe(ROWS);
    await sql(r.repoId, (s) => {
      s.exec("DELETE FROM k_links WHERE a = 1");
      s.exec("UPDATE k_links SET note = 'new' WHERE a = 3000");
      s.exec("INSERT INTO k_links VALUES (-1, 'first', 'tf', 'later')");
      s.exec("INSERT INTO k_links VALUES (99999, 'last', 'tl', 'later')");
    });
    const { rows, pages } = await served(ask, m.id, "k_links");
    expect(pages).toBeGreaterThan(2);
    expect(rows).toHaveLength(ROWS);
    expect(rows.every((row) => row[3] === "was")).toBe(true);
    const keys = rows.map((row) => [row[0], row[1]] as const);
    expect(keys).toEqual(
      [...keys].sort((x, y) =>
        x[0] === y[0]
          ? String(x[1]).localeCompare(String(y[1]))
          : Number(x[0]) - Number(y[0]),
      ),
    );
    expect(new Set(keys.map((k) => k.join())).size).toBe(ROWS);
    // A key that isn't one is refused, not read as the first page.
    for (const bad of ["[1]", '[1,"b",3]', "x", "{}"])
      expect(
        (
          await ask(
            "GET",
            `/${m.id}/tables/k_links?after=${encodeURIComponent(bad)}`,
          )
        ).status,
      ).toBe(400);
  });

  it("a migration that adds a column and fills it leaves writes passing, and the moment as it was", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(LINKS);
      for (const [a, b, tag, note] of AT_MOMENT)
        s.exec("INSERT INTO k_links VALUES (?, ?, ?, ?)", a, b, tag, note);
    });
    const ask = (method: string, path: string) => asAdmin(r.name, method, path);
    const m = await begun(r, 201, ask);
    const added: Migration = {
      aspect: "later",
      version: 1,
      name: "added",
      sql: "ALTER TABLE k_links ADD COLUMN more TEXT; UPDATE k_links SET more = 'filled';",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, added]);
      },
    );
    await sql(r.repoId, (s) => {
      s.exec("UPDATE k_links SET note = 'new', more = 'changed' WHERE a = 1");
      s.exec("DELETE FROM k_links WHERE a = 2");
      s.exec(
        "INSERT OR REPLACE INTO k_links VALUES (3, 'x', 't3', 'replaced', 'more')",
      );
      s.exec("INSERT INTO k_links VALUES (20, 'x', 't20', 'later', 'more')");
    });
    expect((await ask("GET", "/" + m.id)).status).toBe(200);
    const page = await body<{ columns: string[]; rows: unknown[][] }>(
      await ask("GET", `/${m.id}/tables/k_links`),
    );
    expect(page.columns).toEqual(["a", "b", "tag", "note"]);
    expect(page.rows).toEqual(AT_MOMENT);
  });

  it("a migration that changes its key drops the snapshot: its saved rows name other rows by it", async () => {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      s.exec(LINKS);
    });
    const ask = (method: string, path: string) => asAdmin(r.name, method, path);
    const m = await begun(r, 201, ask);
    const rekeyed: Migration = {
      aspect: "later",
      version: 1,
      name: "rekeyed",
      sql: "CREATE TABLE k_links_new (a INTEGER NOT NULL, b TEXT NOT NULL, tag TEXT UNIQUE, note TEXT, PRIMARY KEY (tag)) WITHOUT ROWID; INSERT INTO k_links_new SELECT a, b, tag, note FROM k_links; DROP TABLE k_links; ALTER TABLE k_links_new RENAME TO k_links;",
    };
    await runInDurableObject(
      domain(r.repoId),
      (_: RepoDomain, state: DurableObjectState) => {
        ExportOps.migrate(state.storage, [...MIGRATIONS, rekeyed]);
      },
    );
    expect((await ask("GET", "/" + m.id)).status).toBe(404);
    await sql(r.repoId, (s) => {
      s.exec("INSERT INTO k_links VALUES (1, 'x', 't1', 'after')");
    });
  });
});

// The start fixes the moment and takes one step of counting, so what it reads doesn't grow with what
// the repository holds (githost#662); the rest is export/prepare's, a step at a time.
describe("what an export costs", () => {
  /** A repository with `size` rows in a rowid table and as many in a table without rowids. */
  async function sized(size: number) {
    const r = await repository("private");
    await sql(r.repoId, (s) => {
      for (let i = 1; i <= size; i++) {
        s.exec(
          "INSERT INTO commit_pushes (oid, agent_id, seq, at, act) VALUES (?, ?, ?, ?, 0)",
          i.toString(16).padStart(40, "0"),
          i,
          i,
          i,
        );
        s.exec(
          "INSERT INTO watches (account_id, watch_id, ref, paths, created_at, updated_at) VALUES (?, ?, 'main', '[]', 1, 1)",
          1000 + i,
          "w" + String(i),
        );
      }
    });
    return r;
  }

  it("starts within POST /export's rows at any size, and prepares within export/prepare's a step at a time", async () => {
    const starts: RowsUsed[] = [];
    for (const size of [10, 20_000]) {
      const r = await sized(size);
      // Twice: the second start replaces the first, as a client's retry does.
      for (let i = 0; i < 2; i++)
        starts.push(
          await ownRowsOf(domain(r.repoId), () => call(r.name, "POST", "")),
        );
      let steps = 0;
      await runInDurableObject(domain(r.repoId), (instance: RepoDomain) => {
        const context = instance.initContext(reads(env.directory));
        if (context === undefined) throw new Error("not constructed");
        const [row] = context.sql
          .exec<{ export_id: string }>("SELECT export_id FROM exports")
          .toArray();
        const id = row?.export_id ?? "";
        for (; steps < 100; steps++) {
          const open = ExportSql.select(context.sql, id);
          if (open?.progress === undefined) break;
          const meter = counted(context);
          ExportOps.prepare(meter.context, id);
          within("export/prepare", meter.rows());
        }
        const open = ExportSql.select(context.sql, id);
        expect(open?.progress).toBeUndefined();
        expect(
          open?.manifest.tables.find((t) => t.name === "watches")?.rows,
        ).toBe(size);
        // Each watcher, and nobody else: no owner of a push is an account here past the agents.
        expect(
          open?.manifest.tables.find((t) => t.name === "people")?.rows,
        ).toBeGreaterThanOrEqual(size);
      });
      if (size > 10) expect(steps).toBeGreaterThan(2);
    }
    const most = declared(EXPORT_OBJECT_ROUTES, "POST", "/export");
    for (const s of starts) {
      expect(s.read).toBeLessThanOrEqual(most.read);
      expect(s.written).toBeLessThanOrEqual(most.written);
    }
    // And what grows with the repository is one step's worth, never its rows.
    const [small, , large] = starts;
    expect((large?.read ?? 0) - (small?.read ?? 0)).toBeLessThan(
      STEP_ROWS.read,
    );
  });

  it("drops an export left preparing within export/expire's rows, its triggers with it", async () => {
    const r = await sized(12_000);
    const started = await body<Preparing>(await call(r.name, "POST", ""), 202);
    await runInDurableObject(domain(r.repoId), (instance: RepoDomain) => {
      const context = instance.initContext(reads(env.directory));
      if (context === undefined) throw new Error("not constructed");
      context.sql.exec("UPDATE exports SET until = 1");
      const meter = counted(context);
      ExportOps.expire(meter.context, started.id);
      within("export/expire", meter.rows());
      // Its next step finds it gone, and does nothing.
      ExportOps.prepare(context, started.id);
      expect(
        context.sql
          .exec(
            "SELECT name FROM sqlite_master WHERE name LIKE '\\_x\\_%' ESCAPE '\\'",
          )
          .toArray(),
      ).toEqual([]);
    });
  });
});
