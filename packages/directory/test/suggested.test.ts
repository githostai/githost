import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reads } from "../src/d1.ts";
import {
  AGENT_IDS,
  agentsStartingQuery,
  MAX_SUGGESTED,
  peopleStartingQuery,
  suggested,
} from "../src/read.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");
const SCOUT = AGENT_IDS + 1;

function world(): SqliteD1 {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at, retired_at, revoked) VALUES " +
      "(2, 'Harbor', 'harbor', 'Organization', 1, NULL, 0), (3, 'hanna', 'hanna', 'User', 1, NULL, 0), " +
      "(4, 'Harriet', 'harriet', 'User', 1, NULL, 0), (5, 'hal', 'hal', 'User', 1, 9, 0), " +
      "(6, 'hazel', 'hazel', 'User', 1, NULL, 1), (7, 'ines', 'ines', 'User', 1, NULL, 0), (8, 'h-a', 'h-a', 'User', 1, NULL, 0);" +
      "INSERT INTO id_blocks (b, owner_id) VALUES (1, 2);" +
      "INSERT INTO agents (id, owner_id, name, name_lc, retired_at, revoked, placeholder) VALUES " +
      `(${String(SCOUT)}, 2, 'Scout', 'scout', NULL, 0, 0), (${String(SCOUT + 1)}, 2, 'scribe', 'scribe', 5, 0, 0), ` +
      `(${String(SCOUT + 2)}, 2, 'scraper', 'scraper', NULL, 1, 0), (${String(SCOUT + 3)}, 2, 'sculptor', 'sculptor', NULL, 0, 1), ` +
      `(${String(SCOUT + 4)}, 2, 'pilot', 'pilot', NULL, 0, 0);`,
  );
  return d1;
}
const logins = (xs: readonly { readonly login: string }[]): string[] =>
  xs.map((x) => x.login);

void describe("whom a login box suggests", () => {
  void it("is live people by the first letters of their login, those already here first", async () => {
    const r = reads(world());
    const all = await suggested(r, "ha", []);
    assert.deepEqual(logins(all.others), ["hanna", "Harriet"]);
    const some = await suggested(r, "HA", [4, 7]);
    assert.deepEqual(logins(some.first), ["Harriet"]);
    assert.deepEqual(logins(some.others), ["hanna"]);
  });

  void it("is an owner's live agents once there's a slash, and nobody's before", async () => {
    const r = reads(world());
    assert.deepEqual(logins((await suggested(r, "harbor/sc", [])).others), [
      "Harbor/Scout",
    ]);
    assert.deepEqual(logins((await suggested(r, "harbor/", [])).others), [
      "Harbor/pilot",
      "Harbor/Scout",
    ]);
    assert.deepEqual(logins((await suggested(r, "sc", [])).others), []);
  });

  void it("is ten at most, and reads the two indexes in order", async () => {
    const d1 = world();
    for (let i = 0; i < 40; i++)
      d1.db.exec(
        `INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (${String(100 + i)}, 'pat${String(i)}', 'pat${String(i)}', 'User', 1)`,
      );
    const found = await suggested(reads(d1), "pat", [100, 101]);
    assert.equal(found.first.length + found.others.length, MAX_SUGGESTED);
    for (const q of [
      peopleStartingQuery("pat"),
      agentsStartingQuery("harbor", "sc"),
    ]) {
      const plan = d1.db
        .prepare("EXPLAIN QUERY PLAN " + q.sql)
        .all(...(q.params as (string | number)[]))
        .map((row) => String(row["detail"]))
        .join("; ");
      assert.match(plan, /SEARCH (accounts|g) USING/, plan);
      assert.doesNotMatch(plan, /SCAN (accounts|a|g)\b/, plan);
    }
  });
});
