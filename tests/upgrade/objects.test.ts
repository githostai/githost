// objects.ts on small databases: what an upgraded object lacks beside a new one.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { differing, shapes } from "./objects.ts";

const RECORDS =
  "CREATE TABLE _migrations (aspect TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (aspect, version));";

/** A state folder holding one object, or D1 database, for each path under it. */
function state(
  t: { after: (f: () => void) => void },
  databases: Record<string, string>,
): string {
  const dir = mkdtempSync(join(tmpdir(), "githost-objects-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, sql] of Object.entries(databases)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    const db = new DatabaseSync(join(dir, path));
    db.exec(sql);
    db.close();
  }
  return dir;
}
const account = (id: string): string =>
  `do/githost-auth-AccountDomain/${id}.sqlite`;
const session = (columns: string, ...ran: string[]): string =>
  `${RECORDS} CREATE TABLE Session (${columns}); ${ran
    .map((r) => {
      const [aspect, version] = r.split("/");
      return `INSERT INTO _migrations VALUES ('${String(aspect)}', ${String(version)}, 'x', 0);`;
    })
    .join(" ")}`;

void test("a column a new object has and an upgraded one lacks is named", (t) => {
  const was = shapes(state(t, { [account("a")]: session("id TEXT", "s/1") }));
  const now = shapes(state(t, { [account("a")]: session("id TEXT", "s/1") }));
  const fresh = shapes(
    state(t, { [account("n")]: session("id TEXT, also TEXT", "s/1") }),
  );
  assert.deepEqual(differing(was, now, fresh).problems, [
    "AccountDomain: Session has no column also (1 objects)",
  ]);
});

void test("an object not used since is counted by kind, and a kind with none compared is a difference", (t) => {
  const old = state(t, { [account("a")]: session("id TEXT", "s/1") });
  const fresh = state(t, {
    [account("n")]: session("id TEXT, also TEXT", "s/1", "s/2"),
  });
  const { problems, compared, asleep } = differing(
    shapes(old),
    shapes(old),
    shapes(fresh),
  );
  assert.equal(compared.size, 0);
  assert.deepEqual([...asleep], [["AccountDomain", 1]]);
  assert.deepEqual(problems, [
    "AccountDomain: none was compared, so a fault in one would go unseen",
  ]);
});

void test("a D1 database is compared too", (t) => {
  const d1 = (columns: string): Record<string, string> => ({
    "d1/miniflare-D1DatabaseObject/0123456789.sqlite": `CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE); INSERT INTO d1_migrations (name) VALUES ('0001.sql'); CREATE TABLE repos (${columns});`,
  });
  const old = shapes(state(t, d1("id TEXT")));
  const fresh = shapes(state(t, d1("id TEXT, wiki INTEGER")));
  assert.deepEqual(differing(old, old, fresh).problems, [
    "D1 01234567: repos has no column wiki (1 objects)",
  ]);
});

void test("an object is compared with a new one that has the same aspects", (t) => {
  const codespaces = session("id TEXT", "codespaces/3");
  // An aspect the code no longer lists leaves its record behind.
  const left = session("id TEXT", "codespaces/3", "gone/1");
  const both = `${session("id TEXT", "codespaces/3", "keys/14")} CREATE TABLE keys_saved (name TEXT);`;
  const old = shapes(state(t, { [account("a")]: left, [account("b")]: both }));
  const now = shapes(state(t, { [account("a")]: left, [account("b")]: both }));
  const fresh = shapes(
    state(t, { [account("m")]: both, [account("n")]: codespaces }),
  );
  const ran = now.map((s) => ({
    ...s,
    records: new Set([...s.records, "x/1"]),
  }));
  const freshRan = fresh.map((s) => ({
    ...s,
    records: new Set([...s.records, "x/1"]),
  }));
  const { problems, compared } = differing(old, ran, freshRan);
  assert.deepEqual(problems, []);
  assert.deepEqual([...compared], [["AccountDomain", 2]]);
});
