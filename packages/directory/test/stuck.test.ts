import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { query, reads } from "../src/d1.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { stuckQuery, tellStuck, type StuckObject } from "../src/stuck.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");
const HOUR_MS = 3_600_000;

const ACCOUNT: StuckObject = { object: "aa", kind: "account", number: 7 };
const REPO: StuckObject = { object: "bb", kind: "repository", number: 7 };

function fresh(): SqliteD1 {
  const d1 = new SqliteD1();
  d1.migrate(MIGRATIONS);
  return d1;
}

const read = async (d1: SqliteD1, now: number): Promise<string[]> =>
  (await query(reads(d1), stuckQuery(now))).map(
    (r) =>
      `${r.kind} ${String(r.number)} ${r.step} ${r.means} ${String(r.since)}`,
  );

void describe("steps that are stuck", () => {
  void it("are what each object last said, the longest first, in place of what it said before", async () => {
    assert.equal(DIRECTORY_MIGRATIONS.at(-1), "0026-stuck-steps.sql");
    const d1 = fresh();
    const until = 10 * HOUR_MS;
    await tellStuck(
      d1,
      ACCOUNT,
      [
        { type: "agents/member-left", means: "access", since: 200, until },
        { type: "session/stop", means: "running", since: 100, until },
      ],
      1_000,
    );
    await tellStuck(
      d1,
      REPO,
      [{ type: "repo/delete", means: "stored", since: 150, until }],
      1_000,
    );
    assert.deepEqual(await read(d1, 1_000), [
      "account 7 session/stop running 100",
      "repository 7 repo/delete stored 150",
      "account 7 agents/member-left access 200",
    ]);
    await tellStuck(
      d1,
      ACCOUNT,
      [{ type: "session/stop", means: "running", since: 100, until }],
      2_000,
    );
    await tellStuck(d1, REPO, [], 2_000);
    assert.deepEqual(await read(d1, 2_000), [
      "account 7 session/stop running 100",
    ]);
  });

  void it("say since when they first failed, however late the time they're said again with", async () => {
    const d1 = fresh();
    const said = (since: number, until: number) =>
      tellStuck(
        d1,
        ACCOUNT,
        [{ type: "queue/member-left", means: "access", since, until }],
        since,
      );
    await said(100, 1_000);
    await said(900, 2_000);
    assert.deepEqual(await read(d1, 1_500), [
      "account 7 queue/member-left access 100",
    ]);
    // Over, and stuck again long after: that's another time.
    await said(5_000, 6_000);
    assert.deepEqual(await read(d1, 5_000), [
      "account 7 queue/member-left access 5000",
    ]);
  });

  void it("stop counting by themselves when their object says nothing more, and go with the next telling", async () => {
    const d1 = fresh();
    await tellStuck(
      d1,
      ACCOUNT,
      [{ type: "session/stop", means: "running", since: 1, until: HOUR_MS }],
      1,
    );
    assert.equal((await read(d1, HOUR_MS - 1)).length, 1);
    assert.deepEqual(await read(d1, HOUR_MS), []);
    await tellStuck(d1, REPO, [], HOUR_MS);
    const [row] = d1.db.prepare("SELECT count(*) AS n FROM stuck_steps").all();
    assert.equal(Number(row?.n), 0);
  });
});
