// scripts/migrations-said.ts: what check.ts says of a change to a migration.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { migrationsSaid } from "../../scripts/migrations-said.ts";

const OLD = "apps/repo/migrations/issues/0001-issues.sql";
const NEW = "packages/directory/migrations/directory/0002-more.sql";

/** A repository whose release 9 has OLD, and not NEW. */
function released(): string {
  const root = mkdtempSync(join(tmpdir(), "migrations-said-"));
  const git = (...a: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.test", ...a],
      { cwd: root },
    );
  git("init", "-q");
  mkdirSync(join(root, OLD, ".."), { recursive: true });
  writeFileSync(join(root, OLD), "");
  git("add", ".");
  git("commit", "-q", "-m", "release");
  git("update-ref", "refs/remotes/origin/deploy/9", "HEAD");
  return root;
}

void test("a new migration is named, with who reads it", () => {
  const said = migrationsSaid(released(), [NEW, "apps/repo/src/index.ts"]);
  assert.equal(said.length, 1);
  assert.match(said[0] ?? "", /a migration: packages\/directory\/\S+\.sql\. /);
  assert.match(said[0] ?? "", /ask @githost\/\S+ on its issue/);
  assert.doesNotMatch(said[0] ?? "", /index\.ts/);
});

void test("one that's in a release already is told apart", () => {
  const said = migrationsSaid(released(), [NEW, OLD]);
  assert.equal(said.length, 2);
  assert.match(said[1] ?? "", new RegExp(`^${OLD} is in a release already`));
});

void test("any other change hears nothing", () => {
  assert.deepEqual(
    migrationsSaid(released(), [
      "apps/repo/src/issues/issues-sql.ts",
      "docs/contributing/storage.md",
    ]),
    [],
  );
});
