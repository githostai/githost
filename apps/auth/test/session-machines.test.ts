// session-machines/0004 over what an older githost kept: a session that says nobody was asked has its
// agent's owner, who was; one that says who keeps them.
import { deepStrictEqual, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const sql = (path: string): string =>
  readFileSync(join(import.meta.dirname, "../migrations", path), "utf8");

void test("a session from before who is asked was kept says its agent's owner", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(sql("account/0001-initial.sql"));
  for (const name of ["0001-initial", "0002-asked", "0003-choice"])
    db.exec(sql(`session-machines/${name}.sql`));
  db.exec(
    "INSERT INTO Account (accountId, login, type, name, bio, siteAdmin, ownerId, createdAt) " +
      "VALUES (7, 'sam/scribe', 'Bot', 'scribe', '', 0, 3, 0)",
  );
  db.exec(
    "INSERT INTO SessionMachine (accountId, session, machineId, name, transcripts, askedId) VALUES " +
      "(7, 'old', 'm1', 'Studio', 'githost', NULL), (7, 'new', 'm1', 'Studio', 'machine', 5)",
  );
  db.exec(sql("session-machines/0004-asked-always.sql"));
  deepStrictEqual(
    db
      .prepare(
        "SELECT session, machineId, name, transcripts, askedId FROM SessionMachine ORDER BY session",
      )
      .all()
      .map((row) => ({ ...row })),
    [
      {
        session: "new",
        machineId: "m1",
        name: "Studio",
        transcripts: "machine",
        askedId: 5,
      },
      {
        session: "old",
        machineId: "m1",
        name: "Studio",
        transcripts: "githost",
        askedId: 3,
      },
    ],
  );
  throws(() => {
    db.exec("UPDATE SessionMachine SET askedId = NULL WHERE session = 'old'");
  }, /NOT NULL/);
});
