import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DIRECTORY_MIGRATIONS, FACTS_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const dir = (db: string): string =>
  join(import.meta.dirname, "..", "migrations", db);
const files = (db: string): string[] =>
  readdirSync(dir(db))
    .filter((f) => f.endsWith(".sql"))
    .sort();

void describe("the migrations", () => {
  void it("lists every file the guard counts, in order", () => {
    assert.deepEqual([...DIRECTORY_MIGRATIONS], files("directory"));
    assert.deepEqual([...FACTS_MIGRATIONS], files("facts"));
  });

  void it("apply on SQLite and mark the directory's storage epoch", () => {
    const d1 = new SqliteD1();
    d1.migrate(dir("directory"));
    const rows = d1.db
      .prepare("SELECT v FROM instance_meta WHERE k = 'storage_epoch'")
      .all();
    assert.deepEqual(
      rows.map((r) => r.v),
      ["ids"],
    );
    new SqliteD1().migrate(dir("facts"));
  });

  void it("0030 marks who made each Project, nobody it was shared with moments later, and lets a deleted one's people go", () => {
    const { db } = new SqliteD1();
    const apply = (file: string): void =>
      db.exec(readFileSync(join(dir("directory"), file), "utf8"));
    const shared = "0030-shared-projects.sql";
    for (const file of files("directory").filter((f) => f < shared))
      apply(file);
    const project = db.prepare(
      "INSERT INTO projects (id, owner_id, number, title, title_lc, created_at, updated_at) VALUES (?1, 3, ?1, 't', 't', 1000000, 1000000)",
    );
    const person = db.prepare(
      "INSERT INTO project_people (project_id, account_id, owner_id, given_at) VALUES (?, ?, 3, ?)",
    );
    for (const id of [1, 2, 3]) project.run(id);
    // Project 1: its maker, and somebody a script shared it with four seconds later.
    person.run(1, 7, 1_000_020);
    person.run(1, 9, 1_004_000);
    // Project 2: its maker, by a clock 3 ms behind the one that numbered it.
    person.run(2, 7, 999_997);
    // Project 3: somebody given a role long after.
    person.run(3, 9, 1_600_000);
    // Project 4, deleted.
    person.run(4, 9, 1_000_000);
    apply(shared);
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM project_people WHERE project_id = 4",
        )
        .get()?.["n"],
      0,
    );
    assert.deepEqual(
      db
        .prepare(
          "SELECT project_id, account_id FROM project_people WHERE made = 1 ORDER BY project_id",
        )
        .all()
        .map((r) => [r.project_id, r.account_id]),
      [
        [1, 7],
        [2, 7],
      ],
    );
  });
});
