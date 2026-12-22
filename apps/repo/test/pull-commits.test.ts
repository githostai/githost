// The commits a merged pull request brought in (pulls-commits.ts, #624), over real DO SQL with an
// engine whose `log` walks a list of commits as git does.
import type {
  CodeAction,
  CodeEngineCommit,
  Granted,
} from "@githost/engine/contract";
import { describe, expect, it } from "vitest";
import * as PullsActor from "../src/pulls/pulls-actor.ts";
import type * as PullsCommits from "../src/pulls/pulls-commits.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import migrationCommits from "../migrations/pulls/0019-commits.sql";
import { actOf } from "./fixtures/acts.ts";
import {
  OWNER,
  PERSON,
  T0,
  acting,
  withCollab,
} from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";

const ZERO = "0".repeat(40);
const oidOf = (n: number): string => n.toString(16).padStart(40, "0");
const sig = { name: "Octo", email: "octo@example.com", at: T0 };

/** A history: each commit's parents, the newest first. */
type History = ReadonlyMap<string, readonly string[]>;

type LogParams = {
  readonly start: readonly string[];
  readonly hide: readonly string[];
  readonly limit: number;
};

function reach(history: History, from: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const todo = [...from];
  for (let oid = todo.pop(); oid !== undefined; oid = todo.pop()) {
    if (seen.has(oid)) continue;
    seen.add(oid);
    todo.push(...(history.get(oid) ?? []));
  }
  return seen;
}

/** `access` with an engine that lists `history`; `instead` may answer a read itself. */
function withHistory(
  access: Repo.ContextAccess,
  history: History,
  instead?: (p: LogParams) => Engine.Answer<never> | undefined,
): Repo.ContextAccess {
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
      if (action !== "log")
        return Promise.reject(new Error("unexpected " + action));
      const p = params as LogParams;
      const other = instead?.(p);
      if (other !== undefined) return Promise.resolve(other);
      const hidden = reach(history, p.hide);
      const shown = reach(history, p.start);
      const value: CodeEngineCommit[] = [...history]
        .filter(([oid]) => shown.has(oid) && !hidden.has(oid))
        .slice(0, p.limit)
        .map(([oid, parents]) => ({
          oid,
          tree: ZERO,
          parents: [...parents],
          author: sig,
          committer: sig,
          message: "Work",
        }));
      return Promise.resolve({ ok: true, value } as Engine.Answer<T>);
    },
  };
  return {
    ...access,
    context: {
      ...access.context,
      ports: { ...access.context.ports, engine },
    },
  };
}

function moveMain(access: Repo.ContextAccess, old: string, now: string): void {
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name: "refs/heads/main", old, new: now }],
      { act: actOf(OWNER, null, {}), reason: "merge", session: null },
      T0,
      true,
    ),
  );
}

const open = (access: Repo.ContextAccess, head: string, base: string): number =>
  PullsOps.openPull(
    access,
    acting(PERSON, "write"),
    {
      create: {
        title: "Work",
        head: { ref: "work-" + head.slice(-4), oid: head, repoId: 1001 },
        base: { ref: "main", oid: base, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  ).number;

const merge = (access: Repo.ContextAccess, number: number, oid: string): void =>
  access.context.storage.transactionSync(() =>
    PullsOps.recordMerged(
      access,
      acting(OWNER, "admin"),
      number,
      {
        at: T0,
        by: { accountId: OWNER, ownerId: null },
        oid,
        method: "merge",
      },
      null,
    ),
  );

type Queued = { readonly payload: string; readonly scheduled: number };

/** The queue's pulls/commits messages, taken off it. */
const take = (access: Repo.ContextAccess): Queued[] =>
  access.context.sql
    .exec<Queued>(
      "DELETE FROM actor_queue WHERE type = 'pulls/commits' RETURNING payload, scheduled",
    )
    .toArray();

/** Runs every queued step, as the alarm would, whatever time each waits for; how many ran. */
async function drain(access: Repo.ContextAccess): Promise<number> {
  for (let steps = 0; steps < 100;) {
    const queued = take(access);
    if (queued.length === 0) return steps;
    for (const { payload } of queued) {
      await PullsActor.receive(
        access,
        JSON.parse(payload) as PullsCommits.Message,
      );
      steps += 1;
    }
  }
  throw new Error("the steps never end");
}

const pullsOf = (access: Repo.ContextAccess, oid: string): number[] =>
  PullsSql.selectCommitPulls(access.context.sql, oid, 100);

describe("a merged pull request's commits name it", () => {
  const [BASE, ONE, TWO, THREE, OTHER, UPDATE, MERGE] = [
    1, 2, 3, 4, 5, 6, 7,
  ].map(oidOf) as [string, string, string, string, string, string, string];

  it("each of its own, and none that came from merging main into it", async () => {
    // main: BASE - OTHER - MERGE; the pull: BASE - ONE - UPDATE (main merged in) - THREE.
    const history: History = new Map([
      [MERGE, [OTHER, THREE]],
      [THREE, [UPDATE]],
      [UPDATE, [ONE, OTHER]],
      [OTHER, [BASE]],
      [ONE, [BASE]],
      [BASE, []],
    ]);
    await withCollab(async (plain) => {
      const access = withHistory(plain, history);
      moveMain(access, ZERO, BASE);
      // The base it recorded is the one it was opened against.
      const pull = open(access, THREE, BASE);
      moveMain(access, BASE, OTHER);
      moveMain(access, OTHER, MERGE);
      merge(access, pull, MERGE);
      expect(pullsOf(access, ONE)).toEqual([]);
      await drain(access);
      for (const oid of [ONE, UPDATE, THREE, MERGE])
        expect(pullsOf(access, oid)).toEqual([pull]);
      for (const oid of [OTHER, BASE]) expect(pullsOf(access, oid)).toEqual([]);
    });
  });

  it("when a larger push merged it, so the log has no move to its commit", async () => {
    // One push took main from BASE to TWO's child, past the pull's head.
    const history: History = new Map([
      [MERGE, [TWO]],
      [TWO, [ONE]],
      [ONE, [BASE]],
      [BASE, []],
    ]);
    await withCollab(async (plain) => {
      const access = withHistory(plain, history);
      moveMain(access, ZERO, BASE);
      const pull = open(access, TWO, BASE);
      moveMain(access, BASE, MERGE);
      merge(access, pull, TWO);
      await drain(access);
      expect(pullsOf(access, ONE)).toEqual([pull]);
      expect(pullsOf(access, BASE)).toEqual([]);
    });
  });

  it("when main was later moved away and set back to the merge", async () => {
    const history: History = new Map([
      [MERGE, [BASE, TWO]],
      [TWO, [ONE]],
      [ONE, [BASE]],
      [OTHER, [MERGE]],
      [BASE, []],
    ]);
    await withCollab(async (plain) => {
      const access = withHistory(plain, history);
      moveMain(access, ZERO, BASE);
      const pull = open(access, TWO, BASE);
      moveMain(access, BASE, MERGE);
      merge(access, pull, MERGE);
      moveMain(access, MERGE, OTHER);
      moveMain(access, OTHER, MERGE);
      await drain(access);
      expect(pullsOf(access, ONE)).toEqual([pull]);
    });
  });

  it("past one page, each page from where the last one stopped", async () => {
    const all = Array.from({ length: 250 }, (_, i) => oidOf(1000 + i));
    const history: History = new Map([
      ...all.map((oid, i): [string, string[]] => [oid, [all[i + 1] ?? BASE]]),
      [BASE, []],
    ]);
    const [head] = all;
    if (head === undefined) throw new Error("no head");
    await withCollab(async (plain) => {
      const access = withHistory(plain, history);
      moveMain(access, ZERO, BASE);
      const pull = open(access, head, BASE);
      moveMain(access, BASE, head);
      merge(access, pull, head);
      expect(await drain(access)).toBe(3);
      for (const oid of all) expect(pullsOf(access, oid)).toEqual([pull]);
      expect(pullsOf(access, BASE)).toEqual([]);
      expect(PullsSql.selectUnkept(access.context.sql)).toBeUndefined();
    });
  });

  it("one that can't be read holds up no other: gone at once, failing after five reads", async () => {
    const history: History = new Map([
      [THREE, [TWO]],
      [TWO, [BASE]],
      [BASE, []],
    ]);
    await withCollab(async (plain) => {
      const reads = new Map<string, number>();
      const access = withHistory(plain, history, ({ start }) => {
        const from = start[0] ?? "";
        reads.set(from, (reads.get(from) ?? 0) + 1);
        if (from === ONE) return { ok: false, status: 404, message: "gone" };
        if (from === OTHER) return { ok: false, status: 503, message: "busy" };
        return undefined;
      });
      moveMain(access, ZERO, BASE);
      const good = open(access, THREE, BASE);
      const gone = open(access, ONE, BASE);
      const failing = open(access, OTHER, BASE);
      moveMain(access, BASE, MERGE);
      for (const n of [good, gone, failing]) merge(access, n, MERGE);
      const before = Date.now();
      for (const { payload } of take(access))
        await PullsActor.receive(
          access,
          JSON.parse(payload) as PullsCommits.Message,
        );
      // It waits a minute before it asks again.
      const [again] = take(access);
      expect(again?.scheduled).toBeGreaterThanOrEqual(before + 60_000);
      await PullsActor.receive(
        access,
        JSON.parse(again?.payload ?? "") as PullsCommits.Message,
      );
      await drain(access);
      expect(Object.fromEntries(reads)).toEqual({
        [OTHER]: 5,
        [ONE]: 1,
        [THREE]: 1,
      });
      expect(pullsOf(access, TWO)).toEqual([good]);
    });
  });

  it("those merged before the table was made: the migration queues the read", async () => {
    const history: History = new Map([
      [TWO, [ONE]],
      [ONE, [BASE]],
      [BASE, []],
    ]);
    await withCollab(async (plain) => {
      const access = withHistory(plain, history);
      const { sql } = access.context;
      /** The aspect as it was, then the migration. */
      const migrate = (): void => {
        sql.exec("DROP TABLE pull_commits");
        sql.exec("DROP INDEX pulls_commits_unkept");
        sql.exec("ALTER TABLE pulls DROP COLUMN commits_kept");
        sql.exec(migrationCommits);
      };
      take(access);
      migrate();
      expect(take(access)).toEqual([]);
      moveMain(access, ZERO, BASE);
      const pull = open(access, TWO, BASE);
      moveMain(access, BASE, TWO);
      merge(access, pull, TWO);
      take(access);
      migrate();
      await drain(access);
      expect(pullsOf(access, ONE)).toEqual([pull]);
    });
  });
});
