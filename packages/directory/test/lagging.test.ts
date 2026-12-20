// The directory's reads with a read replica that lags (sqlite-d1.ts `behind`): what one request makes,
// the next finds at once, and a request sees its own writes; a miss is asked of the primary only when
// a replica answered it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  query,
  reads,
  write,
  type D1Like,
  type D1SessionLike,
} from "../src/d1.ts";
import { accountByLogin, repoByName, repoByNameQuery } from "../src/read.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");
const expected = DIRECTORY_MIGRATIONS;

/** A D1 whose replica has caught up with Octo (2) and nothing of theirs. */
function lagging(): SqliteD1 {
  const d1 = new SqliteD1({ behind: true });
  d1.migrate(MIGRATIONS);
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (2, 'Octo', 'octo', 'User', 10)",
  );
  d1.catchUp();
  return d1;
}

/** `d1`, counting the batches its sessions run. */
function counting(d1: D1Like): { db: D1Like; batches: () => number } {
  let n = 0;
  return {
    db: {
      withSession: (c?: string): D1SessionLike => {
        const s = d1.withSession(c);
        return {
          prepare: (sql) => s.prepare(sql),
          batch: (statements) => {
            n++;
            return s.batch(statements);
          },
          getBookmark: () => s.getBookmark(),
        };
      },
    },
    batches: () => n,
  };
}

/** Another request makes Octo's repository `cat`. */
async function makeCat(d1: D1Like): Promise<void> {
  await write({ reads: reads(d1), expected }, [
    {
      sql: "INSERT INTO repos (id, owner_id, name, name_lc, created_at, state, at) VALUES (10, 2, 'cat', 'cat', 20, 'ready', 20) RETURNING id",
      params: [],
    },
  ]);
}

void describe("the directory's reads, with a replica that lags", () => {
  void it("finds a repository another request just made, where a replica doesn't have it yet", async () => {
    const d1 = lagging();
    await makeCat(d1);
    // The replica hasn't it: a read that asked only the replica would answer 404.
    assert.deepEqual(
      await query(reads(d1), repoByNameQuery("octo", "cat")),
      [],
    );
    const c = counting(d1);
    assert.equal((await repoByName(reads(c.db), "Octo", "cat"))?.id, 10);
    // The replica's miss, then the primary's answer.
    assert.equal(c.batches(), 2);
  });

  void it("asks the primary nothing more for a name a replica has", async () => {
    const d1 = lagging();
    await makeCat(d1);
    d1.catchUp();
    const c = counting(d1);
    assert.equal((await repoByName(reads(c.db), "octo", "cat"))?.id, 10);
    assert.equal(c.batches(), 1);
  });

  void it("asks again only when a replica answered: where the primary did, its miss stands", async () => {
    const plain = new SqliteD1();
    plain.migrate(MIGRATIONS);
    const c = counting(plain);
    assert.equal(await repoByName(reads(c.db), "octo", "nothing"), undefined);
    assert.equal(c.batches(), 1);
    // With a replica, a name nothing has costs one more call, and no more.
    const behind = counting(lagging());
    assert.equal(
      await repoByName(reads(behind.db), "octo", "nothing"),
      undefined,
    );
    assert.equal(behind.batches(), 2);
  });

  void it("asks the primary again at most once a request", async () => {
    const d1 = lagging();
    const c = counting(d1);
    const r = reads(c.db);
    assert.equal(await repoByName(r, "octo", "nothing"), undefined);
    assert.equal(await repoByName(r, "octo", "none"), undefined);
    // The first miss: the replica, then the primary. The second reads from that bookmark, once.
    assert.equal(c.batches(), 3);
  });

  void it("sees its own write in the same request, though it read the replica before", async () => {
    const d1 = lagging();
    const c = counting(d1);
    const r = reads(c.db);
    assert.equal(await accountByLogin(r, "mona"), undefined);
    await write({ reads: r, expected }, [
      {
        sql: "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (5, 'mona', 'mona', 'User', 30) RETURNING id",
        params: [],
      },
    ]);
    const before = c.batches();
    assert.equal((await accountByLogin(r, "mona"))?.id, 5);
    // From the write's bookmark, which the replica hasn't reached: the primary answers, once.
    assert.equal(c.batches() - before, 1);
  });
});
