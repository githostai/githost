// A read D1 is slow to answer, for a request somebody is waiting on: asked once more after LATE_MS, and
// the first answer taken (d1.ts `inTime`, githost#1172). A write never is, nor a read nobody waits for.
import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import {
  LATE_MS,
  REQUEST_RETRIES,
  primary,
  query,
  reads,
  requestReads,
  write,
  type D1Like,
  type D1SessionLike,
  type D1StatementLike,
  type Query,
} from "../src/d1.ts";
import { repoByName } from "../src/read.ts";
import { DIRECTORY_MIGRATIONS } from "../src/schema.ts";
import { SqliteD1 } from "./sqlite-d1.ts";

const MIGRATIONS = join(import.meta.dirname, "..", "migrations", "directory");

const LOGINS: Query<{ login: string }[]> = {
  sql: "SELECT login FROM accounts WHERE id IN (2, 5) ORDER BY id",
  params: [],
};

/** One call made of a Held D1: where its session started, and how to let it answer or fail. */
interface Call {
  readonly from: string | undefined;
  answer(): void;
  fail(why: string): void;
}

/** `d1`, each of whose calls waits until the test lets it answer; it reads when it's let go. */
function held(d1: SqliteD1): { db: D1Like; calls: Call[] } {
  const calls: Call[] = [];
  const hold = <T>(from: string | undefined, run: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      calls.push({
        from,
        answer: () => void run().then(resolve, reject),
        fail: (why) => {
          reject(new Error(why));
        },
      });
    });
  const real = new WeakMap<D1StatementLike, D1StatementLike>();
  const db: D1Like = {
    withSession(from) {
      const s: D1SessionLike = d1.withSession(from);
      let answered = false;
      const statement = (of: D1StatementLike): D1StatementLike => {
        const out: D1StatementLike = {
          bind: (...values) => statement(of.bind(...values)),
          all: <T>() =>
            hold(from, () => {
              answered = true;
              return of.all<T>();
            }),
        };
        real.set(out, of);
        return out;
      };
      return {
        prepare: (sql) => statement(s.prepare(sql)),
        batch: (all) =>
          hold(from, () => {
            answered = true;
            return s.batch(all.map((x) => real.get(x) ?? x));
          }),
        // As D1 has it: none until the session has been answered.
        getBookmark: () => (answered ? s.getBookmark() : null),
      };
    },
  };
  return { db, calls };
}

/** Everything already due runs: the promises settled so far, and what they lead to. */
const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** The clock moves on by `ms`, and what that leads to runs. */
async function pass(ms: number): Promise<void> {
  await settle();
  mock.timers.tick(ms);
  await settle();
}

function octo(options: { readonly behind?: boolean } = {}): SqliteD1 {
  const d1 = new SqliteD1(options);
  d1.migrate(MIGRATIONS);
  d1.db.exec(
    "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (2, 'Octo', 'octo', 'User', 10)",
  );
  d1.catchUp();
  return d1;
}

/** Who a read found. */
const names = (rows: readonly { login: string }[]): string[] =>
  rows.map((r) => r.login);

const nth = (calls: readonly Call[], n: number): Call => {
  const call = calls[n];
  if (call === undefined) throw new Error("no call " + String(n));
  return call;
};

void describe("a directory read that's late", () => {
  let said: string[] = [];
  beforeEach(() => {
    said = [];
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    mock.method(console, "log", (line: string) => said.push(line));
  });
  afterEach(() => {
    mock.timers.reset();
    mock.restoreAll();
  });

  void it("is asked once more, and the second's answer is taken while the first still hangs", async () => {
    const { db, calls } = held(octo());
    const got = query(requestReads(db), LOGINS);
    await pass(LATE_MS - 1);
    assert.equal(calls.length, 1);
    await pass(1);
    assert.equal(calls.length, 2);
    nth(calls, 1).answer();
    assert.deepEqual(names(await got), ["Octo"]);
    assert.equal(said.length, 1);
    assert.match(said[0] ?? "", /"answered":"second"/);
    // The first's failure, later, is nobody's.
    nth(calls, 0).fail("late and lost");
    await settle();
  });

  void it("takes the first's answer when it comes before the second's", async () => {
    const { db, calls } = held(octo());
    const got = query(requestReads(db), LOGINS);
    await pass(LATE_MS);
    nth(calls, 0).answer();
    assert.deepEqual(names(await got), ["Octo"]);
    assert.match(said[0] ?? "", /"answered":"first"/);
  });

  void it("isn't asked again when it answers, or fails, in time", async () => {
    const { db, calls } = held(octo());
    const r = requestReads(db);
    const got = query(r, LOGINS);
    nth(calls, 0).answer();
    await got;
    const failing = query(r, LOGINS);
    nth(calls, 1).fail("no such table");
    await assert.rejects(failing, /no such table/);
    await pass(LATE_MS * 3);
    assert.equal(calls.length, 2);
  });

  void it("answers though one of the two fails, and fails as the first did when both do", async () => {
    const { db, calls } = held(octo());
    const got = query(requestReads(db), LOGINS);
    await pass(LATE_MS);
    nth(calls, 1).fail("the second's");
    await settle();
    nth(calls, 0).answer();
    assert.deepEqual(names(await got), ["Octo"]);

    const both = query(requestReads(db), LOGINS);
    await pass(LATE_MS);
    nth(calls, 3).fail("the second's");
    nth(calls, 2).fail("the first's");
    await assert.rejects(both, /the first's/);
  });

  void it("is asked again once a request, however many are late", async () => {
    const { db, calls } = held(octo());
    const r = requestReads(db);
    const all = [query(r, LOGINS), query(r, LOGINS), query(r, LOGINS)];
    await pass(LATE_MS * 5);
    assert.equal(calls.length, 4);
    for (const c of calls) c.answer();
    await Promise.all(all);
  });

  void it("adds at most REQUEST_RETRIES to a lookup, with a miss on a late replica", async () => {
    const d1 = octo({ behind: true });
    const { db, calls } = held(d1);
    const r = requestReads(db);
    const got = repoByName(r, "octo", "nothing");
    await pass(LATE_MS);
    nth(calls, 1).answer();
    await settle();
    // The replica had nothing, so the primary is asked, and however late it is, once.
    assert.equal(nth(calls, 2).from, "first-primary");
    await pass(LATE_MS * 5);
    assert.equal(calls.length, 1 + REQUEST_RETRIES);
    nth(calls, 2).answer();
    assert.equal(await got, undefined);
  });

  void it("asks the primary again when the read has to see the primary", async () => {
    const { db, calls } = held(octo({ behind: true }));
    const got = primary(requestReads(db), [LOGINS]);
    await pass(LATE_MS);
    assert.deepEqual(
      calls.map((c) => c.from),
      ["first-primary", "first-primary"],
    );
    nth(calls, 1).answer();
    assert.deepEqual(names((await got)[0]), ["Octo"]);
  });

  void it("sees what the request wrote, in the second read too", async () => {
    const d1 = octo({ behind: true });
    const { db, calls } = held(d1);
    const r = requestReads(db);
    const wrote = write({ reads: r, expected: DIRECTORY_MIGRATIONS }, [
      {
        sql: "INSERT INTO accounts (id, login, login_lc, type, created_at) VALUES (5, 'mona', 'mona', 'User', 30) RETURNING id",
        params: [],
      },
    ]);
    nth(calls, 0).answer();
    await wrote;
    const got = query(r, LOGINS);
    await pass(LATE_MS);
    assert.equal(nth(calls, 2).from, r.wrote);
    nth(calls, 2).answer();
    assert.deepEqual(names(await got), ["Octo", "mona"]);
  });

  void it("never takes the request further back than another of its reads has seen", async () => {
    // The first session's copy is at version 9, and any other's is a replica still at 5.
    const answers: (() => void)[] = [];
    let opened = 0;
    const db: D1Like = {
      withSession() {
        const version = ++opened === 1 ? "9" : "5";
        let seen: string | null = null;
        const statement: D1StatementLike = {
          bind: () => statement,
          all: <T>() =>
            new Promise<{ results: T[] }>((resolve) => {
              answers.push(() => {
                seen = version;
                resolve({ results: [] });
              });
            }),
        };
        return {
          prepare: () => statement,
          batch: () => Promise.reject(new Error("no batch here")),
          getBookmark: () => seen,
        };
      },
    };
    const r = requestReads(db);
    const late = query(r, LOGINS);
    await pass(LATE_MS);
    // `late` has been asked again (1), from nothing seen yet; another read of the request (2) sees 9 first.
    const beside = query(r, LOGINS);
    assert.equal(answers.length, 3);
    answers[2]?.();
    await beside;
    answers[1]?.();
    await late;
    assert.equal(r.session?.getBookmark(), "9");
  });

  void it("never asks a write again, nor a read nobody waits for", async () => {
    const { db, calls } = held(octo());
    const wrote = write(
      { reads: requestReads(db), expected: DIRECTORY_MIGRATIONS },
      [{ sql: "UPDATE accounts SET login = login RETURNING id", params: [] }],
    );
    const background = query(reads(db), LOGINS);
    await pass(LATE_MS * 5);
    assert.equal(calls.length, 2);
    for (const c of calls) c.answer();
    await Promise.all([wrote, background]);
  });
});
