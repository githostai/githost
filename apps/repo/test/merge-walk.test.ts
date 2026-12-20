// When a base moves (merge-walk.ts; docs/contributing/pull-requests.md#when-a-base-moves): an open pull request the move can't have changed
// keeps its answer with nothing written for it, and every other one is computed again. Each case that
// must be checked is here beside one like it that's left alone, so a rule that goes takes a test with it.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { CodeActions } from "@githost/engine/contract";
import type * as Engine from "../src/repo/engine-port.ts";
import { describe, expect, it } from "vitest";
import * as MergeOps from "../src/merge/merge-ops.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import { WALK_PAGE, walkStep } from "../src/merge/merge-walk.ts";
import type * as Merge from "../src/merge/merge.ts";
import type * as Overlaps from "../src/overlaps/overlaps.ts";
import * as OverlapsSql from "../src/overlaps/overlaps-sql.ts";
import * as Protection from "../src/protection/protection.ts";
import * as PullsOps from "../src/pulls/pulls-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  ALL_WRITE,
  AGENT,
  OWNER,
  T0,
  acting,
  queued,
  withCollab,
} from "./fixtures/collab-world.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import * as Rules from "./fixtures/rules.ts";

const oid = (n: number, with_ = "0"): string => String(n).padStart(40, with_);
/** Where main was, where it goes, and where it goes next. */
const ONE = oid(1, "a");
const TWO = oid(2, "a");
const THREE = oid(3, "a");
/** Where every head left main. */
const LEFT = oid(9, "b");

type Moved = CodeActions["base-moved"]["answer"];
type State = Merge.MethodState["state"];

const state = (s: State): Merge.MethodState => ({
  state: s,
  reason: null,
  conflicts: [],
  conflictCount: 0,
});

const ownersOf = (over: Partial<Merge.Owners>): Merge.Owners => ({
  file: "CODEOWNERS",
  sets: [],
  truncated: false,
  error: null,
  unowned: 0,
  unownedSample: [],
  ...over,
});

/** The walk's ask, as the engine reads it. */
function askOf(params: Engine.Params): CodeActions["base-moved"]["params"] {
  const { from, to, heads, paths } = params;
  if (
    typeof from !== "string" ||
    typeof to !== "string" ||
    !Array.isArray(heads) ||
    !heads.every((h) => typeof h === "string") ||
    typeof paths !== "number"
  )
    throw new Error("not a base-moved ask: " + JSON.stringify(params));
  return { from, to, heads, paths };
}

/** `access` whose engine says main's move changed `paths`, with `over` for the rest, and what it's asked. */
function moving(
  access: Repo.ContextAccess,
  paths: readonly string[],
  over: Partial<Moved> & { readonly refused?: boolean } = {},
  during: () => void = () => undefined,
): {
  access: Repo.ContextAccess;
  asked: CodeActions["base-moved"]["params"][];
} {
  const asked: CodeActions["base-moved"]["params"][] = [];
  const engine: Engine.Port = {
    ...noEngine,
    code<T>(
      _granted: unknown,
      action: string,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      if (action !== "base-moved")
        return Promise.reject(new Error("unexpected engine call: " + action));
      const ask = askOf(params);
      asked.push(ask);
      during();
      const { refused, ...rest } = over;
      const answer: Engine.Answer<Moved> =
        refused === true
          ? { ok: false, status: 404, message: "gone" }
          : {
              ok: true,
              value: {
                forward: true,
                paths: [...paths],
                truncated: false,
                bases: ask.heads.map(() => LEFT),
                ...rest,
              },
            };
      return Promise.resolve(answer as Engine.Answer<T>);
    },
  };
  return {
    asked,
    access: {
      ...access,
      context: {
        ...access.context,
        ports: { ...access.context.ports, engine },
      },
    },
  };
}

const setTip = (access: Repo.ContextAccess, tip: string): void => {
  access.context.sql.exec(
    "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid",
    tip,
  );
};

let branch = 0;
/** An open pull request into main that changes `paths`, checked at ONE. */
function pull(
  access: Repo.ContextAccess,
  paths: readonly string[],
  over: {
    readonly check?: Partial<Merge.Check>;
    readonly row?: Partial<Overlaps.Row> | null;
  } = {},
): number {
  const { sql } = access.context;
  branch += 1;
  const head = oid(branch, "c");
  const { number } = PullsOps.openPull(
    access,
    acting(AGENT, "write", OWNER),
    {
      create: {
        title: "Change " + paths.join(", "),
        head: { ref: "b" + String(branch), oid: head, repoId: 1001 },
        base: { ref: "main", oid: ONE, repoId: 1001 },
      },
      mentions: [],
    },
    T0,
  );
  MergeSql.putOpen(sql, number, "main");
  MergeSql.putCheck(sql, number, {
    head,
    tip: ONE,
    base: LEFT,
    methods: {
      merge: state("clean"),
      squash: state("clean"),
      rebase: state("clean"),
    },
    owners: null,
    at: T0,
    ...over.check,
  });
  if (over.row !== null)
    OverlapsSql.putMeasure(sql, {
      ref: "refs/heads/b" + String(branch),
      baseRef: "main",
      headOid: head,
      paths,
      wide: null,
      pull: number,
      pushedAt: T0,
      agentId: AGENT,
      ownerId: OWNER,
      ...over.row,
    });
  return number;
}

/** Main goes to `tip` from `from`, with the queue emptied first. */
function move(
  access: Repo.ContextAccess,
  from: string | null,
  tip: string,
  now: number,
): void {
  access.context.sql.exec("DELETE FROM actor_queue");
  setTip(access, tip);
  MergeOps.baseMoved(access, "main", from, now);
}

/** The pull requests a merge/compute waits for. */
const computing = (sql: SqlStorage): number[] =>
  sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = 'merge/compute' ORDER BY messageId",
    )
    .toArray()
    .map((r) => (JSON.parse(r.payload) as { number: number }).number);

const gateOf = (access: Repo.ContextAccess, n: number): Merge.Gate =>
  MergeOps.gate(
    access,
    { acting: null, bypass: false, reviewers: ALL_WRITE },
    n,
  );

describe("a moved base's walk", () => {
  it("leaves alone the pull requests it can't have changed, and computes the rest", async () => {
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      setTip(plain, ONE);
      const alone = [
        pull(plain, ["src/own.ts"]),
        // Beside a changed file, and named like one.
        pull(plain, ["docs/b.md", "src/ab.ts"]),
      ];
      const again = [
        pull(plain, ["src/own.ts", "src/a.ts"]),
        // A folder where the base has a file, and a file where the base has a folder.
        pull(plain, ["lib/x.ts"]),
        pull(plain, ["docs/guide"]),
      ];
      const { access, asked } = moving(plain, [
        "docs/guide/one.md",
        "lib",
        "src/a.ts",
      ]);
      move(access, ONE, TWO, T0 + 10);
      const before = [...alone, ...again].map((n) => gateOf(access, n).checked);
      await walkStep(access, "main", T0 + 11);
      return {
        asked,
        before,
        alone: alone.map((n) => gateOf(access, n).checked),
        again: again.map((n) => gateOf(access, n).checked),
        stored: alone.map((n) => MergeSql.selectCheck(sql, n)?.tip),
        computed: computing(sql).map((n) => again.indexOf(n)),
        walk: MergeSql.selectWalk(sql, "main"),
      };
    });
    expect(out.asked).toHaveLength(1);
    expect(out.asked[0]).toMatchObject({ from: ONE, to: TWO });
    expect(out.before).toEqual([false, false, false, false, false]);
    expect(out.alone).toEqual([true, true]);
    expect(out.again).toEqual([false, false, false]);
    expect(out.stored).toEqual([ONE, ONE]);
    expect(out.computed).toEqual([0, 1, 2]);
    expect(out.walk).toEqual({
      covered: TWO,
      began: T0 + 11,
      tip: null,
      tipBegan: null,
      after: 0,
    });
  });

  it("computes one whose stored answer or overlaps row can't say, though it shares no file", async () => {
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      setTip(plain, ONE);
      const none = ["src/own.ts"];
      const cases: Record<string, number> = {
        alone: pull(plain, none),
        noRow: pull(plain, none, { row: null }),
        rowOfAnotherHead: pull(plain, none, { row: { headOid: LEFT } }),
        rowOfAnotherBase: pull(plain, none, { row: { baseRef: "next" } }),
        cutRow: pull(plain, none, { row: { wide: "capped" } }),
        emptyRow: pull(plain, []),
        staleCheck: pull(plain, none, { check: { tip: THREE } }),
        noBase: pull(plain, none, { check: { base: null } }),
        refused: pull(plain, none, {
          check: {
            methods: {
              merge: state("unavailable"),
              squash: state("unavailable"),
              rebase: state("unavailable"),
            },
          },
        }),
        rebaseAlone: pull(plain, none, {
          check: {
            methods: {
              merge: state("clean"),
              squash: state("clean"),
              rebase: state("conflict"),
            },
          },
        }),
        bothConflict: pull(plain, none, {
          check: {
            methods: {
              merge: state("conflict"),
              squash: state("conflict"),
              rebase: state("conflict"),
            },
          },
        }),
        ownerUnknown: pull(plain, none, {
          check: {
            owners: ownersOf({
              sets: [
                {
                  pattern: "*",
                  names: ["@acme/new"],
                  accounts: [],
                  teams: [],
                  unresolved: ["@acme/new"],
                  paths: 1,
                  sample: [],
                },
              ],
            }),
          },
        }),
        ownersFailed: pull(plain, none, {
          check: { owners: ownersOf({ error: "couldn't look them up" }) },
        }),
        auto: pull(plain, none),
        waiting: pull(plain, none),
      };
      sql.exec(
        "INSERT INTO auto_merge (number, method, enabled_by_id, act, enabled_at) VALUES (?, 'merge', ?, 0, ?)",
        cases["auto"],
        OWNER,
        T0,
      );
      sql.exec(
        "INSERT INTO merge_queue_entries (number, base, seq, head, state, enqueuer_id, act, enqueued_at) VALUES (?, 'main', 1, ?, 'queued', ?, 0, ?)",
        cases["waiting"],
        LEFT,
        OWNER,
        T0,
      );
      const { access } = moving(plain, ["docs/other.md"]);
      move(access, ONE, TWO, T0 + 10);
      await walkStep(access, "main", T0 + 11);
      const computed = new Set(computing(sql));
      return Object.entries(cases)
        .filter(([, n]) => !computed.has(n))
        .map(([name]) => name);
    });
    expect(out).toEqual(["alone", "bothConflict"]);
  });

  it("computes one whose branch leaves the base somewhere else now", async () => {
    const out = await withCollab(async (plain) => {
      setTip(plain, ONE);
      const pulls = [0, 1, 2].map((i) => pull(plain, [`src/${String(i)}.ts`]));
      // None known then, and none now: that's no sign it's the same.
      pulls.push(pull(plain, ["src/3.ts"], { check: { base: null } }));
      const { access } = moving(plain, ["docs/other.md"], {
        bases: [LEFT, TWO, null, null],
      });
      move(access, ONE, TWO, T0 + 10);
      await walkStep(access, "main", T0 + 11);
      return computing(access.context.sql).map((n) => pulls.indexOf(n));
    });
    expect(out).toEqual([1, 2, 3]);
  });

  it("computes everyone when the move was a rewrite, was too big to list, or changed what governs them all", async () => {
    const cases: [string[], Partial<Moved> & { refused?: boolean }][] = [
      [["docs/other.md"], {}],
      [["docs/other.md"], { forward: false }],
      [["docs/other.md"], { truncated: true }],
      [["docs/other.md"], { refused: true }],
      [[".github/CODEOWNERS"], {}],
      [["docs/deep/.gitattributes"], {}],
    ];
    const out: number[] = [];
    for (const [paths, over] of cases)
      out.push(
        await withCollab(async (plain) => {
          setTip(plain, ONE);
          pull(plain, ["src/a.ts"]);
          pull(plain, ["src/b.ts"]);
          const { access } = moving(plain, paths, over);
          move(access, ONE, TWO, T0 + 10);
          await walkStep(access, "main", T0 + 11);
          return computing(access.context.sql).length;
        }),
      );
    expect(out).toEqual([0, 2, 2, 2, 2, 2]);
  });

  it("asks nothing of the engine, and computes everyone, where it isn't known what the last tip was", async () => {
    const out = await withCollab(async (plain) => {
      setTip(plain, ONE);
      pull(plain, ["src/a.ts"]);
      const { access, asked } = moving(plain, []);
      move(access, null, TWO, T0 + 10);
      await walkStep(access, "main", T0 + 11);
      return { asked: asked.length, computed: computing(plain.context.sql) };
    });
    expect(out.asked).toBe(0);
    expect(out.computed).toHaveLength(1);
  });

  it("keeps an answer over several moves, but not one made on the way to a tip nobody walked to", async () => {
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      setTip(plain, ONE);
      const n = pull(plain, ["src/a.ts"]);
      const other = pull(plain, ["src/b.ts"]);
      const { access } = moving(plain, ["docs/other.md"]);
      move(access, ONE, TWO, T0 + 10);
      await walkStep(access, "main", T0 + 11);
      // Computed at a tip that came and went before the next walk began.
      const check = MergeSql.selectCheck(sql, other);
      if (check === undefined) throw new Error("no check");
      MergeSql.putCheck(sql, other, { ...check, tip: LEFT, at: T0 + 20 });
      move(access, TWO, THREE, T0 + 30);
      const between = gateOf(access, n).checked;
      await walkStep(access, "main", T0 + 31);
      return {
        between,
        after: gateOf(access, n).checked,
        stored: MergeSql.selectCheck(sql, n)?.tip,
        computed: computing(sql).map((x) => [n, other].indexOf(x)),
      };
    });
    expect(out).toEqual({
      between: false,
      after: true,
      stored: ONE,
      computed: [1],
    });
  });

  it("no longer calls a branch up to date with its base once the base has moved on", async () => {
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      setTip(plain, ONE);
      const n = pull(plain, ["src/a.ts"], {
        check: {
          methods: {
            merge: state("fast-forward"),
            squash: state("clean"),
            rebase: state("fast-forward"),
          },
        },
      });
      Rules.put(
        sql,
        "main",
        {
          ...Protection.MIGRATED,
          reviews: null,
          checks: { strict: true, contexts: [], runner: [] },
        },
        OWNER,
        T0,
      );
      const reasons = () => gateOf(access, n).blockers.map((b) => b.reason);
      const { access } = moving(plain, ["docs/other.md"]);
      const before = reasons();
      move(access, ONE, TWO, T0 + 10);
      await walkStep(access, "main", T0 + 11);
      return { before, after: reasons(), computed: computing(sql) };
    });
    expect(out).toEqual({ before: [], after: ["behind"], computed: [] });
  });

  it("goes a page at a time, and a push meanwhile is the next walk", async () => {
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      setTip(plain, ONE);
      const pulls = Array.from({ length: WALK_PAGE + 1 }, (_, i) =>
        pull(plain, [`src/${String(i)}.ts`]),
      );
      const { access, asked } = moving(plain, ["docs/other.md"]);
      move(access, ONE, TWO, T0 + 10);
      await walkStep(access, "main", T0 + 11);
      const first = {
        heads: asked[0]?.heads.length,
        walk: MergeSql.selectWalk(sql, "main"),
        checked: gateOf(access, pulls[0] ?? 0).checked,
      };
      setTip(access, THREE);
      MergeOps.baseMoved(access, "main", TWO, T0 + 12);
      await walkStep(access, "main", T0 + 13);
      const second = MergeSql.selectWalk(sql, "main");
      const waiting = queued(access).filter(
        (m) => m.type === "merge/base",
      ).length;
      await walkStep(access, "main", T0 + 14);
      await walkStep(access, "main", T0 + 15);
      return {
        first,
        second,
        waiting,
        went: asked.map((a) => [a.from, a.to, a.heads.length]),
        all: pulls.every((n) => gateOf(access, n).checked),
        computed: computing(sql),
        last: pulls[WALK_PAGE - 1],
      };
    });
    expect(out.first).toEqual({
      heads: WALK_PAGE,
      walk: {
        covered: ONE,
        began: 0,
        tip: TWO,
        tipBegan: T0 + 11,
        after: out.last,
      },
      checked: false,
    });
    expect(out.second).toMatchObject({
      covered: TWO,
      began: T0 + 11,
      tip: null,
    });
    expect(out.waiting).toBe(1);
    expect(out.went).toEqual([
      [ONE, TWO, WALK_PAGE],
      [ONE, TWO, 1],
      [TWO, THREE, WALK_PAGE],
      [TWO, THREE, 1],
    ]);
    expect(out.all).toBe(true);
    expect(out.computed).toEqual([]);
  });

  it("computes one whose check, or auto-merge, changed while the engine answered", async () => {
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      setTip(plain, ONE);
      const pushed = pull(plain, ["src/a.ts"]);
      const armed = pull(plain, ["src/b.ts"]);
      const current = pull(plain, ["src/c.ts"]);
      const { access } = moving(plain, ["docs/other.md"], {}, () => {
        const was = MergeSql.selectCheck(sql, pushed);
        const now = MergeSql.selectCheck(sql, current);
        if (was === undefined || now === undefined) throw new Error("no check");
        MergeSql.putCheck(sql, pushed, { ...was, head: LEFT });
        MergeSql.putCheck(sql, current, { ...now, tip: TWO, at: T0 + 12 });
        sql.exec(
          "INSERT INTO auto_merge (number, method, enabled_by_id, act, enabled_at) VALUES (?, 'merge', ?, 0, ?)",
          armed,
          OWNER,
          T0,
        );
      });
      move(access, ONE, TWO, T0 + 10);
      await walkStep(access, "main", T0 + 11);
      return computing(sql).map((n) => [pushed, armed, current].indexOf(n));
    });
    expect(out).toEqual([0, 1]);
  });

  it("computes one checked at a tip the base has come back from", async () => {
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      setTip(plain, ONE);
      const same = pull(plain, ["src/a.ts"]);
      const between = pull(plain, ["src/b.ts"], {
        check: { tip: TWO, at: T0 + 12 },
      });
      const { access } = moving(plain, []);
      move(access, ONE, TWO, T0 + 10);
      // Back before the walk runs.
      move(access, TWO, ONE, T0 + 13);
      await walkStep(access, "main", T0 + 14);
      return computing(sql).map((n) => [same, between].indexOf(n));
    });
    expect(out).toEqual([1]);
  });

  it("asks for a check when auto-merge is turned on before the walk has ended, and not again once refused", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      setTip(access, ONE);
      const n = pull(access, ["src/a.ts"]);
      sql.exec(
        "INSERT INTO auto_merge (number, method, enabled_by_id, act, enabled_at) VALUES (?, 'merge', ?, 0, ?)",
        n,
        OWNER,
        T0,
      );
      const asks = (attempt: () => unknown): number[] => {
        sql.exec("DELETE FROM actor_queue");
        attempt();
        return computing(sql);
      };
      const due = () => MergeOps.attemptDue(access, n, ALL_WRITE);
      const queue = () => MergeOps.attemptQueued(access, n);
      const current = [asks(due), asks(queue)];
      move(access, ONE, TWO, T0 + 10);
      const behind = [asks(due), asks(queue)];
      const was = MergeSql.selectCheck(sql, n);
      if (was === undefined) throw new Error("no check");
      const no = state("unavailable");
      MergeSql.putCheck(sql, n, {
        ...was,
        tip: TWO,
        methods: { merge: no, squash: no, rebase: no },
      });
      return { n, current, behind, refused: [asks(due), asks(queue)] };
    });
    expect(out).toEqual({
      n: out.n,
      current: [[], []],
      behind: [[out.n], [out.n]],
      refused: [[], []],
    });
  });

  it("forgets a base that moves with nothing open into it, and a check when its pull is opened again", async () => {
    const out = await withCollab((access) => {
      const { sql } = access.context;
      setTip(access, ONE);
      const n = pull(access, ["src/a.ts"]);
      move(access, ONE, TWO, T0 + 10);
      const open = MergeSql.selectWalk(sql, "main")?.covered;
      MergeOps.closed(access, n, T0 + 11);
      move(access, TWO, THREE, T0 + 12);
      const none = MergeSql.selectWalk(sql, "main");
      const kept = MergeSql.selectCheck(sql, n)?.tip;
      MergeOps.opened(access, n, "main", T0 + 13);
      return { open, none, kept, check: MergeSql.selectCheck(sql, n) };
    });
    expect(out).toEqual({
      open: ONE,
      none: undefined,
      kept: ONE,
      check: undefined,
    });
  });
});
