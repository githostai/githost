import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { codeMigrationsIn, migrationChanges } from "./compare.ts";

/** A repository whose commits hold just the migrations named, and what `use` finds between two of them. */
function changes(
  from: readonly string[],
  to: readonly string[],
): ReturnType<typeof migrationChanges> {
  const dir = mkdtempSync(join(tmpdir(), "githost-compare-"));
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd: dir, encoding: "utf8" },
    ).trim();
  const commit = (files: readonly string[]): string => {
    rmSync(join(dir, "apps"), { recursive: true, force: true });
    for (const f of files) {
      const path = join(dir, "apps/repo/migrations", f);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "SELECT 1;\n");
    }
    git("add", "-A");
    git("commit", "-qm", "x");
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    return migrationChanges(dir, commit(from), commit(to));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const at = (f: string): string => `apps/repo/migrations/${f}`;

void test("a new migration is one to read, and a number left out between two is no problem", () => {
  assert.deepEqual(
    changes(["ci/0001-tables.sql"], ["ci/0001-tables.sql", "ci/0003-runs.sql"]),
    { added: [at("ci/0003-runs.sql")], problems: [] },
  );
});

void test("a number that's live under another name is refused, and so is one used twice", () => {
  const { problems } = changes(
    ["ci/0001-tables.sql", "ci/0002-runs.sql"],
    ["ci/0001-tables.sql", "ci/0002-jobs.sql", "ci/0002-logs.sql"],
  );
  assert.deepEqual(problems, [
    `${at("ci/0002-runs.sql")} is live, and here that number is ${at("ci/0002-jobs.sql")}`,
    `${at("ci/0002-jobs.sql")} and ${at("ci/0002-logs.sql")} have the same number`,
    `${at("ci/0002-runs.sql")} is live, and here that number is ${at("ci/0002-logs.sql")}`,
  ]);
});

void test("files folded into the last one, and a whole aspect gone, are fine; one taken out of a list isn't", () => {
  const live = ["ci/0001-tables.sql", "ci/0002-runs.sql", "ci/0003-logs.sql"];
  assert.deepEqual(changes(live, ["ci/0003-logs.sql"]).problems, []);
  assert.deepEqual(
    changes([...live, "old/0001-tables.sql"], live).problems,
    [],
  );
  assert.deepEqual(
    changes(live, ["ci/0001-tables.sql", "ci/0003-logs.sql"]).problems,
    [`${at("ci/0002-runs.sql")} is live, and gone here`],
  );
});

void test("a migration written in code is found by its `run`, and one in SQL isn't among them", () => {
  assert.deepEqual(
    codeMigrationsIn(`[
  { aspect: "runner", version: 4, name: "tables", sql: migration0004 },
  {
    aspect: "runner-audit",
    version: 2,
    name: "who-may-use-one",
    // Said why here.
    run: moveListChanges,
  },
  { aspect: "stop", version: 1, name: "unnamed", run(storage) {} },
]`),
    ["runner-audit 2, who-may-use-one", "stop 1, unnamed"],
  );
});
