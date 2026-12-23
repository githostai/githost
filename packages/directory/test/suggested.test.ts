import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { reads } from "../src/d1.ts";
import {
  AGENT_IDS,
  agentsNamed,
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

void describe("agents by name", () => {
  /** The world, and ines's agents beside harbor's. */
  function named(): SqliteD1 {
    const d1 = world();
    const agent = (
      id: number,
      owner: number,
      name: string,
      retired: number | null = null,
    ) =>
      d1.db.exec(
        `INSERT INTO agents (id, owner_id, name, name_lc, retired_at, revoked, placeholder) VALUES (${String(AGENT_IDS + id)}, ${String(owner)}, '${name}', '${name.toLowerCase()}', ${String(retired)}, 0, 0)`,
      );
    d1.db.exec("INSERT INTO id_blocks (b, owner_id) VALUES (2, 7)");
    agent(20, 2, "box-10");
    agent(21, 2, "box-9");
    agent(22, 2, "Box");
    agent(23, 2, "sand-box");
    agent(24, 2, "box-1", 5);
    agent(25, 7, "box-2");
    agent(26, 4, "box-of-harriets");
    return d1;
  }
  const ask = async (
    owners: readonly number[],
    part: string,
    whole?: string,
    each = 10,
  ) => {
    const { within, exact } = await agentsNamed(reads(named()), {
      owners,
      part,
      whole,
      each,
    });
    return [logins(within), exact?.login];
  };

  void it("puts the name itself first, then those that start so, the live before the retired, in counting order", async () => {
    assert.deepEqual(await ask([2, 7], "BOX"), [
      [
        "Harbor/Box",
        "ines/box-2",
        "Harbor/box-9",
        "Harbor/box-10",
        "Harbor/box-1",
        "Harbor/sand-box",
      ],
      undefined,
    ]);
  });

  void it("finds nobody of an owner it wasn't given, but for a whole login", async () => {
    assert.deepEqual(await ask([7], "box"), [["ines/box-2"], undefined]);
    assert.deepEqual(await ask([], "box"), [[], undefined]);
    assert.deepEqual(await ask([7], "box-9", "harbor/box-9"), [
      [],
      "Harbor/box-9",
    ]);
    assert.deepEqual(await ask([7], "box-", "harbor/box-"), [
      ["ines/box-2"],
      undefined,
    ]);
    // One that was never anybody's isn't found by either.
    assert.deepEqual(await ask([2], "sculptor", "harbor/sculptor"), [
      [],
      undefined,
    ]);
  });

  void it("keeps every owner's nearest, however many another has", async () => {
    assert.deepEqual(await ask([2, 7], "box-", undefined, 1), [
      ["ines/box-2", "Harbor/box-9"],
      undefined,
    ]);
  });
});
