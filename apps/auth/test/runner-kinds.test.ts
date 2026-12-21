// runner/0005 over what an older githost kept: every runner, live or removed, is carried across as it
// was, and the table made again holds each kind to its own shape.
import { deepStrictEqual, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const sql = (path: string): string =>
  readFileSync(join(import.meta.dirname, "../migrations/runner", path), "utf8");

const COLUMNS =
  "accountId, id, name, kind, capacity, hash, agentId, createdBy, createdAt, lastUsedAt, revokedAt, revokedBy, linked, linkedAt";

void test("every runner is carried across as it was, and each kind keeps its shape", () => {
  const db = new DatabaseSync(":memory:");
  const insert = (values: string): void => {
    db.exec(`INSERT INTO Runner (${COLUMNS}) VALUES (${values})`);
  };
  const rows = () =>
    db
      .prepare(`SELECT ${COLUMNS} FROM Runner ORDER BY id`)
      .all()
      .map((row) => ({ ...row }));
  const indexes = () =>
    db
      .prepare(
        "SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'Runner' AND sql IS NOT NULL ORDER BY name",
      )
      .all()
      .map((row) => ({ ...row }));

  db.exec(sql("0004-tables.sql"));
  insert(
    "3, 'a1', 'studio', 'local', 4, 'h1', NULL, 3, 10, 20, NULL, NULL, 1, 15",
  );
  insert(
    "3, 'a2', 'attic', 'local', 2, 'h2', NULL, 3, 11, 21, 31, 'owner', 0, 30",
  );
  insert(
    "3, 'a3', 'shed', 'local', 1, 'h3', NULL, 3, 12, NULL, 32, 'self', NULL, NULL",
  );
  insert(
    "3, 'b1', 'scribe', 'container', 1, NULL, 7, 3, 13, 23, NULL, NULL, NULL, NULL",
  );
  insert(
    "3, 'b2', 'scout', 'container', 1, NULL, 8, 3, 14, 24, 34, 'owner', NULL, NULL",
  );
  const before = rows();
  const indexed = indexes();

  db.exec(sql("0005-revoked-by.sql"));
  deepStrictEqual(before.length, 5);
  deepStrictEqual(rows(), before);
  deepStrictEqual(indexes(), indexed);

  // A codespace is no one agent's and has no credential; the other two are as they were.
  insert(
    "3, 'c1', 'harbor', 'codespace', 4, NULL, NULL, 3, 15, NULL, NULL, NULL, NULL, NULL",
  );
  for (const wrong of [
    "3, 'x', 'x', 'codespace', 4, 'h9', NULL, 3, 15, NULL, NULL, NULL, NULL, NULL",
    "3, 'x', 'x', 'codespace', 4, NULL, 9, 3, 15, NULL, NULL, NULL, NULL, NULL",
    "3, 'x', 'x', 'local', 4, NULL, NULL, 3, 15, NULL, NULL, NULL, NULL, NULL",
    "3, 'x', 'x', 'local', 4, 'h9', 9, 3, 15, NULL, NULL, NULL, NULL, NULL",
    "3, 'x', 'x', 'container', 1, NULL, NULL, 3, 15, NULL, NULL, NULL, NULL, NULL",
    "3, 'x', 'x', 'container', 1, 'h9', 9, 3, 15, NULL, NULL, NULL, NULL, NULL",
  ])
    throws(() => {
      insert(wrong);
    }, /CHECK/);
});
