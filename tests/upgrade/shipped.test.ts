import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { changedSince, sqlOf } from "./shipped.ts";

void test("a comment or white space isn't SQL; what's in quotes is", () => {
  assert.equal(
    sqlOf("-- why\nCREATE  TABLE a (\n  b /* c */ TEXT\n);"),
    "CREATE TABLE a ( b TEXT );",
  );
  assert.notEqual(sqlOf("SELECT '--a'"), sqlOf("SELECT '--b'"));
  assert.equal(sqlOf("SELECT 'it''s -- in'"), "SELECT 'it''s -- in'");
});

void test("a shipped migration edited or gone is named; a new one, or a changed comment, isn't", () => {
  const root = mkdtempSync(join(tmpdir(), "githost-shipped-"));
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: root, encoding: "utf8" },
    ).trim();
  const write = (name: string, sql: string): void => {
    writeFileSync(join(root, "apps/x/migrations/a", name), sql);
  };
  const commit = (): string => {
    git("add", "-A");
    git("commit", "-qm", "x");
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    mkdirSync(join(root, "apps/x/migrations/a"), { recursive: true });
    write("0001-tables.sql", "-- one\nCREATE TABLE a (b TEXT);\n");
    write("0002-c.sql", "ALTER TABLE a ADD COLUMN c TEXT;\n");
    write("0003-d.sql", "ALTER TABLE a ADD COLUMN d TEXT;\n");
    const from = commit();
    write("0001-tables.sql", "-- said better\nCREATE TABLE a (b TEXT);\n");
    write("0002-c.sql", "ALTER TABLE a ADD COLUMN c INTEGER;\n");
    rmSync(join(root, "apps/x/migrations/a/0003-d.sql"));
    write("0004-e.sql", "ALTER TABLE a ADD COLUMN e TEXT;\n");
    assert.deepEqual(changedSince(root, from, commit()), [
      "apps/x/migrations/a/0002-c.sql: its SQL changed",
      "apps/x/migrations/a/0003-d.sql: gone",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
