// The record aspect over real DO SQL, with a scripted engine: passes and what arms them, the tips
// they read, the projects they store, the summary a page reads, and the files read on demand (a
// role's guide, a devcontainer.json).
import { actOf } from "./fixtures/acts.ts";
import type {
  CodeAction,
  CodeActions,
  CodeRecordAnswer,
  CodeRecordCommit,
  CodeGranted,
  Granted,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { describe, expect, it, vi } from "vitest";
import * as RecordConfig from "../src/record/record-config.ts";
import * as RecordDevcontainer from "../src/record/record-devcontainer.ts";
import * as RecordGuide from "../src/record/record-guide.ts";
import * as RecordOps from "../src/record/record-ops.ts";
import * as RecordSql from "../src/record/record-sql.ts";
import * as RecordTips from "../src/record/record-tips.ts";
import * as RefsOps from "../src/refs/refs-ops.ts";
import type * as Engine from "../src/repo/engine-port.ts";
import type * as Repo from "../src/repo/repo.ts";
import { noEngine } from "./fixtures/engine-fake.ts";
import { OWNER, T0, queued, withCollab } from "./fixtures/collab-world.ts";

const ZERO = "0".repeat(40);
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const D = "d".repeat(40);
/** git's times are whole seconds: these two commits share one. */
const SECOND = 1_700_000_000_000;

type RecordParams = CodeActions["record"]["params"];
/** A project as a full record answer reports it. */
type EngineProject = Extract<
  CodeRecordAnswer,
  { config: unknown }
>["projects"][number];

/** An engine that answers the record pass from `answers`, in order, recording each call's params. */
function scripted(
  answers: CodeRecordAnswer[],
  calls: RecordParams[],
): Engine.Port {
  return {
    ...noEngine,
    code<T>(
      _granted: Granted,
      action: CodeAction,
      params: Engine.Params,
    ): Promise<Engine.Answer<T>> {
      if (action !== "record")
        return Promise.reject(new Error("unexpected " + action));
      calls.push(params as RecordParams);
      const next = answers.shift();
      if (next === undefined)
        return Promise.reject(new Error("no answer scripted"));
      return Promise.resolve({ ok: true, value: next as T });
    },
  };
}

function withEngine(
  access: Repo.ContextAccess,
  engine: Engine.Port,
): Repo.ContextAccess {
  const { context } = access;
  return {
    ...access,
    context: {
      ...context,
      ports: { ...context.ports, engine },
    },
  };
}

const commit = (
  sha: string,
  at: number,
  email = "7+alice@noreply.127.0.0.1",
): CodeRecordCommit => ({
  sha,
  subject: "a change",
  at,
  author: { name: "Alice", email },
});

/** A full answer at `builtFrom`: the root a project with a status file. */
function full(
  builtFrom: string,
): Extract<CodeRecordAnswer, { projects: unknown[] }> {
  return {
    githost: true,
    config: { tree: null, parsed: { keys: {}, warnings: [] } },
    places: {
      from: builtFrom,
      sig: "places",
      projects: [""],
      truncated: false,
    },
    built_from: builtFrom,
    ref: "refs/heads/main",
    status: null,
    plan: null,
    projects: [
      {
        path: "",
        name: "",
        heading: null,
        parent: null,
        status_path: "STATUS.md",
        status_line: "Going well.",
        plan: null,
        last: commit(builtFrom, SECOND),
        authors: [{ name: "Alice", email: "7+alice@noreply.127.0.0.1" }],
        branch: null,
        activity: [],
        status: null,
      },
    ],
    projects_truncated: false,
    notes: [],
    branches: [],
    branches_total: 1,
    activity: [],
  };
}

/** Move main to `oid` through RefsOps' one door, as a push does. */
function push(
  access: Repo.ContextAccess,
  old: string,
  oid: string,
  at: number,
  name = "refs/heads/main",
  forced?: boolean,
): void {
  access.context.storage.transactionSync(() =>
    RefsOps.apply(
      access,
      [{ name, old, new: oid, ...(forced === undefined ? {} : { forced }) }],
      {
        act: actOf(1),
        reason: "push",
        session: null,
      },
      at,
      true,
    ),
  );
}

describe("record: reading a write at once", () => {
  it("answers past SETTLE_MS when the engine doesn't, and leaves the armed pass queued", async () => {
    vi.useFakeTimers();
    try {
      const out = await withCollab(async (plain) => {
        const asked: CodeAction[] = [];
        const stuck: Engine.Port = {
          ...noEngine,
          code<T>(_g: Granted, action: CodeAction): Promise<Engine.Answer<T>> {
            asked.push(action);
            return new Promise<Engine.Answer<T>>(() => undefined);
          },
        };
        const access = withEngine(plain, stuck);
        push(access, ZERO, A, T0);
        let settled = false;
        const settling = RecordOps.settle(access, T0).then(() => {
          settled = true;
        });
        await vi.advanceTimersByTimeAsync(2_900);
        const early = settled;
        await vi.advanceTimersByTimeAsync(200);
        await settling;
        return {
          early,
          settled,
          asked,
          armed: queued(access).filter((m) => m.type === "record/compute")
            .length,
        };
      });
      expect(out).toEqual({
        early: false,
        settled: true,
        asked: ["record"],
        armed: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("record: passes", () => {
  it("applies the newer of two out at once, and drops the one that read the branches before it", async () => {
    const out = await withCollab(async (plain) => {
      const pending: ((a: CodeRecordAnswer) => void)[] = [];
      const engine: Engine.Port = {
        ...noEngine,
        code<T>(): Promise<Engine.Answer<T>> {
          return new Promise<Engine.Answer<T>>((resolve) => {
            pending.push((a) => {
              resolve({ ok: true, value: a as T });
            });
          });
        },
      };
      const access = withEngine(plain, engine);
      push(access, ZERO, A, T0);
      // The armed pass, then a write's settle after another push.
      const older = RecordOps.compute(access, T0 + 1_500);
      await vi.waitFor(() => {
        expect(pending.length).toBe(1);
      });
      push(access, A, B, T0 + 2_000);
      const newer = RecordOps.compute(access, T0 + 2_100);
      await vi.waitFor(() => {
        expect(pending.length).toBe(2);
      });
      pending[1]?.(full(B));
      await newer;
      pending[0]?.(full(A));
      await older;
      return RecordOps.summary(access, "").builtFrom;
    });
    expect(out).toBe(B);
  });

  it("reads again what was pushed while one was out, and waits for a push after a refusal", async () => {
    const calls: RecordParams[] = [];
    const out = await withCollab(async (plain) => {
      const { sql } = plain.context;
      const armed = (): number => {
        const n = queued(plain).filter(
          (m) => m.type === "record/compute",
        ).length;
        sql.exec("DELETE FROM actor_queue WHERE type = 'record/compute'");
        return n;
      };
      let moved = false;
      const script = scripted([full(A), full(B)], calls);
      const access = withEngine(plain, {
        ...script,
        async code<T>(
          g: CodeGranted,
          action: CodeAction,
          params: Engine.Params,
        ) {
          const answer = await script.code<T>(g, action, params);
          if (!moved) {
            moved = true;
            push(plain, A, B, T0 + 1_600);
          }
          return answer;
        },
      });
      push(access, ZERO, A, T0);
      const first = armed();
      await RecordOps.compute(access, T0 + 1_500);
      const again = armed();
      await RecordOps.compute(access, T0 + 1_700);
      const settled = armed();
      push(access, B, C, T0 + 2_000);
      armed();
      const refusing = withEngine(plain, {
        ...noEngine,
        code: () =>
          Promise.resolve({
            ok: false as const,
            status: 422,
            message: "too many branches",
          }),
      });
      await RecordOps.compute(refusing, T0 + 2_100);
      return {
        armed: [first, again, settled, armed()],
        builtFrom: RecordOps.summary(access, "").builtFrom,
      };
    });
    expect(calls.map((c) => c.tips)).toEqual([
      [["refs/heads/main", A]],
      [["refs/heads/main", B]],
    ]);
    expect(out).toEqual({ armed: [1, 1, 0, 0], builtFrom: B });
  });

  it("is an empty record until there's a default branch, then that branch's", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(
        plain,
        scripted([{ built_from: null, ref: null }, full(B)], []),
      );
      push(access, ZERO, A, T0, "refs/heads/feature");
      await RecordOps.compute(access, T0 + 1_500);
      const before = RecordOps.summary(access, "");
      push(access, ZERO, B, T0 + 2_000);
      await RecordOps.compute(access, T0 + 3_500);
      return { before, after: RecordOps.summary(access, "") };
    });
    expect(out.before).toMatchObject({ pending: false, builtFrom: null });
    expect(out.after).toMatchObject({
      pending: false,
      builtFrom: B,
      project: { path: "", statusLine: "Going well." },
    });
  });

  it("an agent who worked here is still named once others' commits fill every project's authors", async () => {
    const SCOUT = 2 ** 40 + 5;
    const out = await withCollab(async (plain) => {
      const scouts = full(A);
      const access = withEngine(
        plain,
        scripted(
          [
            {
              ...scouts,
              projects: scouts.projects.map((p) => ({
                ...p,
                authors: [
                  {
                    name: "scout",
                    email: `${String(SCOUT)}+ines/scout@noreply.127.0.0.1`,
                  },
                ],
              })),
            },
            full(B),
          ],
          [],
        ),
      );
      push(access, ZERO, A, T0);
      await RecordOps.compute(access, T0 + 1_500);
      push(access, A, B, T0 + 2_000);
      await RecordOps.compute(access, T0 + 3_500);
      return RecordOps.projects(access, "", null);
    });
    // Alice wrote the last commits, and is a person: only agents are kept.
    expect(out.projects[0]?.authors).toEqual([{ accountId: 7, name: "Alice" }]);
    expect(out.workers).toEqual([SCOUT]);
  });
});

describe("record: the tips a pass reads", () => {
  const branch = (i: number): string =>
    `refs/heads/b${String(i).padStart(3, "0")}`;
  const oid = (i: number): string => i.toString(16).padStart(40, "0");
  /** `run`'s answer, and the rows it read and wrote. */
  const counted = <T>(
    sql: Repo.Context["sql"],
    run: () => T,
  ): { value: T; read: number; written: number } => {
    const cursors: { rowsRead: number; rowsWritten: number }[] = [];
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", {
      configurable: true,
      value: (query: string, ...bindings: unknown[]) => {
        const cursor = exec(query, ...bindings);
        cursors.push(cursor);
        return cursor;
      },
    });
    try {
      const value = run();
      return {
        value,
        read: cursors.reduce((n, c) => n + c.rowsRead, 0),
        written: cursors.reduce((n, c) => n + c.rowsWritten, 0),
      };
    } finally {
      Reflect.deleteProperty(sql, "exec");
    }
  };

  it("are the default branch, the branches named and the hundred moved last, with the count of all", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      push(access, ZERO, A, T0);
      for (let i = 1; i <= 250; i++)
        push(access, ZERO, oid(i), T0 + i, branch(i));
      push(access, ZERO, D, T0 + 300, "refs/heads/gh-readonly-queue/main/pr-1");
      push(access, oid(3), B, T0 + 301, branch(3));
      const { tips, total } = RecordTips.current(sql, [
        "refs/heads/main",
        branch(7),
        "refs/heads/never",
      ]);
      expect(total).toBe(251);
      expect(tips).toEqual([
        [branch(3), B],
        [branch(7), oid(7)],
        ...Array.from({ length: 99 }, (_, i) => [
          branch(152 + i),
          oid(152 + i),
        ]),
        ["refs/heads/main", A],
      ]);
      return Promise.resolve();
    });
  });

  it("stay whole as branches are deleted, past what's kept", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      push(access, ZERO, A, T0);
      for (let i = 1; i <= 250; i++)
        push(access, ZERO, oid(i), T0 + i, branch(i));
      for (let i = 250; i > 100; i--)
        push(access, oid(i), ZERO, T0 + 1_000 - i, branch(i));
      const { tips, total } = RecordTips.current(sql, ["refs/heads/main"]);
      expect(total).toBe(101);
      expect(tips).toEqual([
        ...Array.from({ length: 100 }, (_, i) => [branch(1 + i), oid(1 + i)]),
        ["refs/heads/main", A],
      ]);
      return Promise.resolve();
    });
  });

  it("cost a move one row written, and a pass no more rows read with more branches", async () => {
    await withCollab((access) => {
      const { sql } = access.context;
      push(access, ZERO, A, T0);
      const cost = (): { move: number; written: number; pass: number } => {
        const move = counted(sql, () => {
          RecordTips.moved(sql, [{ name: "refs/heads/main", old: A, new: A }]);
        });
        const pass = counted(sql, () =>
          RecordTips.current(sql, ["refs/heads/main", branch(1)]),
        );
        return { move: move.read, written: move.written, pass: pass.read };
      };
      for (let i = 1; i <= 110; i++)
        push(access, ZERO, oid(i), T0 + i, branch(i));
      const few = cost();
      for (let i = 111; i <= 400; i++)
        push(access, ZERO, oid(i), T0 + i, branch(i));
      expect(cost()).toEqual(few);
      expect(few.written).toBe(1);
      expect(few.pass).toBeLessThanOrEqual(5);
      return Promise.resolve();
    });
  });

  it("stores its answer where a pass was last counted higher, as by the counter before this one", async () => {
    const out = await withCollab(async (plain) => {
      const access = withEngine(plain, scripted([full(A), full(B)], []));
      const { sql } = access.context;
      // An object from before record-tips: a summary counted at 5000, and no row of the branches moved.
      RecordSql.putSummary(sql, true, null, 5000, T0 - 1);
      // A pass left armed across the deploy, with no push since.
      push(access, ZERO, A, T0);
      RecordSql.metaSet(sql, "moved", undefined);
      await RecordOps.compute(access, T0 + 1);
      const first = RecordSql.selectSummary(sql);
      push(access, A, B, T0 + 2);
      await RecordOps.compute(access, T0 + 3);
      return { first, second: RecordSql.selectSummary(sql) };
    });
    expect(out.first?.computed_at).toBe(T0 + 1);
    expect(out.second?.computed_at).toBe(T0 + 3);
    expect(out.second?.gen).toBeGreaterThan(5000);
  });

  it("reads a project's branch the pass after it's found, however long ago it moved", async () => {
    const calls: RecordParams[] = [];
    await withCollab(async (plain) => {
      const found = full(A);
      const answer: CodeRecordAnswer = {
        ...found,
        // Its branch is project/trail, by the pattern a config that names none has.
        places: { ...found.places, projects: ["", "projects/trail"] },
      };
      const access = withEngine(plain, scripted([answer, answer], calls));
      push(access, ZERO, B, T0, "refs/heads/project/trail");
      for (let i = 1; i <= 120; i++)
        push(access, ZERO, oid(i), T0 + i, branch(i));
      push(access, ZERO, A, T0 + 200);
      // Each pass is run as the drain runs it: out of the queue first.
      const taken = (): boolean => {
        const waits = queued(access).some((m) => m.type === "record/compute");
        access.context.sql.exec(
          "DELETE FROM actor_queue WHERE type = 'record/compute'",
        );
        return waits;
      };
      expect(taken()).toBe(true);
      await RecordOps.compute(access, T0 + 300);
      expect(taken()).toBe(true);
      await RecordOps.compute(access, T0 + 400);
      expect(taken()).toBe(false);
    });
    const trail = ["refs/heads/project/trail", B];
    expect(calls[0]?.tips).not.toContainEqual(trail);
    expect(calls[1]?.tips).toContainEqual(trail);
  });
});

describe("record: the projects a pass stores", () => {
  it("writes those that changed, deletes those gone, and nothing when none did", async () => {
    await withCollab((plain) => {
      const { sql } = plain.context;
      const changed = (): number =>
        sql.exec<{ n: number }>("SELECT total_changes() AS n").toArray()[0]
          ?.n ?? 0;
      const stored = () =>
        sql
          .exec<{ path: string; body: string }>(
            "SELECT path, body FROM record_projects ORDER BY path",
          )
          .toArray()
          .map((r) => [r.path, (JSON.parse(r.body) as { name: string }).name]);
      const project = (
        path: string,
        name: string,
      ): RecordSql.StoredProject => ({
        project: {
          path,
          name,
          title: null,
          parent: null,
          statusPath: null,
          statusLine: null,
          statusBranch: null,
          plan: null,
          last: null,
          authors: [],
          branch: null,
        },
        doc: null,
        activity: [],
      });
      const write = (...projects: RecordSql.StoredProject[]): number => {
        const before = changed();
        RecordSql.replaceProjects(sql, projects);
        return changed() - before;
      };
      const [a, b, c] = [
        project("a", "A"),
        project("b", "B"),
        project("c", "C"),
      ];
      expect(write(a, b, c)).toBe(3);
      expect(write(a, b, c), "nothing changed").toBe(0);
      expect(write(a, project("b", "Bee"), c), "one changed").toBe(1);
      expect(write(a, project("b", "Bee")), "one gone").toBe(1);
      expect(stored()).toEqual([
        ["a", "A"],
        ["b", "Bee"],
      ]);
      return Promise.resolve();
    });
  });
});

describe("record: the summary a page reads", () => {
  /** A project as the engine reports it, with `activity` commits on its own branch. */
  function project(
    path: string,
    parent: string | null,
    activity: (CodeRecordCommit & { branch: string; project: string })[],
  ): EngineProject {
    return {
      path,
      name: path.split("/").at(-1) ?? "",
      heading: null,
      parent,
      status_path: path === "" ? "STATUS.md" : path + "/STATUS.md",
      status_line: null,
      plan: null,
      last: activity[0] ?? null,
      authors: [],
      branch: null,
      activity,
      status: null,
    };
  }
  const on = (sha: string, at: number, p: string) => ({
    ...commit(sha, at),
    branch: "refs/heads/main",
    project: p,
  });

  it("keeps the capped flags and truncation, counts projects below, and pages a project's activity with its sub-projects'", async () => {
    // a holds b; a has 20 commits of its own and b 15 more, one shared: 34 distinct, past a page.
    const own = Array.from({ length: 20 }, (_, i) =>
      on("1" + i.toString(16).padStart(39, "0"), SECOND - i * 1000, "a"),
    );
    const sub = [
      on(own[0]?.sha ?? "", SECOND, "a/b"),
      ...Array.from({ length: 14 }, (_, i) =>
        on(
          "2" + i.toString(16).padStart(39, "0"),
          SECOND - 500 - i * 1000,
          "a/b",
        ),
      ),
    ];
    const base = full(A);
    if (!("config" in base)) throw new Error("a full answer has its config");
    const answer: CodeRecordAnswer = {
      ...base,
      config: {
        tree: null,
        parsed: { keys: {}, warnings: [] },
      },
      projects: [
        project("", null, []),
        project("a", "", own),
        project("a/b", "a", sub),
      ],
      branches: [
        {
          name: "refs/heads/feature",
          sha: B,
          ahead: 3,
          behind: 1000,
          capped: true,
          ahead_capped: false,
          behind_capped: true,
          last: commit(B, SECOND),
        },
      ],
      branches_total: 9,
    };
    const calls: RecordParams[] = [];
    const out = await withCollab(async (plain) => {
      const engined = withEngine(plain, scripted([answer], calls));
      const { entity } = engined.context;
      // The owner's login, as the directory names it: the status documents' links are built on it.
      const access: Repo.ContextAccess = {
        ...engined,
        context: {
          ...engined.context,
          ports: {
            ...engined.context.ports,
            directory: {
              ...engined.context.ports.directory,
              logins: async (ids) =>
                new Map(
                  ids
                    .filter((id) => id === entity.ownerId)
                    .map((id) => [id, "my org"]),
                ),
            },
          },
        },
      };
      push(access, ZERO, A, T0);
      for (const name of ["feature", "second", "third"])
        push(access, ZERO, B, T0, "refs/heads/" + name);
      await RecordOps.compute(access, T0 + 1_500);
      return {
        root: RecordOps.summary(access, ""),
        name: entity.name,
        all: RecordOps.projects(access, "", null),
        afterRoot: RecordOps.projects(access, "", ""),
        underA: RecordOps.projects(access, "a", null),
        unknown: (() => {
          try {
            return RecordOps.projects(access, "nowhere", null);
          } catch (e) {
            return e;
          }
        })(),
        a: RecordOps.summary(access, "a"),
        b: RecordOps.summary(access, "a/b"),
      };
    });
    expect(out.root.branches).toMatchObject([
      { capped: true, aheadCapped: false, behindCapped: true },
    ]);
    // Its own count of its branches: the engine's is of the tips it was sent.
    expect(out.root.branchesTotal).toBe(4);
    expect(out.root.branchesTruncated).toBe(true);
    expect(out.root.config).toEqual({
      status: ["STATUS.md"],
      plan: ["PLAN.md"],
      include: [],
      exclude: [],
      branch: "project/{name}",
    });
    // The root holds a, which holds b: two below the root, one below a.
    expect(out.root.project?.below).toBe(2);
    expect(out.root.projects).toMatchObject([{ path: "a", below: 1 }]);
    // a's page: its 20 and b's 15, the shared commit once, newest first: 34, a page of 30 and more.
    expect(out.a.projectActivity).toHaveLength(30);
    expect(out.a.activityMore).toBe(true);
    const ats = out.a.projectActivity.map((x) => x.at);
    expect(ats).toEqual([...ats].sort((x, y) => y - x));
    expect(new Set(out.a.projectActivity.map((x) => x.sha)).size).toBe(30);
    expect(out.a.branches).toEqual([]);
    expect(out.a.branchesTruncated).toBe(false);
    expect(out.b.projectActivity).toHaveLength(15);
    expect(out.b.activityMore).toBe(false);
    expect(out.b.project?.below).toBe(0);
    // Projects: every one, the root first; after a cursor; under one, itself first.
    expect(out.all.projects.map((p) => [p.path, p.below])).toEqual([
      ["", 2],
      ["a", 1],
      ["a/b", 0],
    ]);
    expect(out.all.next).toBeNull();
    expect(out.all.pending).toBe(false);
    expect(out.afterRoot.projects.map((p) => p.path)).toEqual(["a", "a/b"]);
    expect(out.underA.projects.map((p) => p.path)).toEqual(["a", "a/b"]);
    expect(out.unknown).toMatchObject({ status: 404 });
    // The engine renders status documents' links as a README's, from the site's root.
    const page = "/my%20org/" + encodeURIComponent(out.name);
    expect(calls[0]?.links).toEqual({
      blob: page + "/blob?ref={ref}&path={path}",
      tree: page + "/tree?ref={ref}&path={path}",
      raw: page + "/raw?ref={ref}&path={path}",
    });
  });
});

describe("how sessions' transcripts are kept (GET /record/transcripts)", () => {
  const days = (keys: Record<string, unknown>): number | null =>
    RecordConfig.transcriptDaysOf({ keys, warnings: [] });

  const warned = (keys: Record<string, unknown>): number =>
    RecordConfig.settingWarnings({ keys, warnings: [] }).length;

  it("off is none, whatever the days; days are whole and at most ten years, as the parse's strings; else the default, said when it's a mistake", () => {
    for (const off of ["off", "Off", "false"])
      expect(days({ transcripts: off, transcripts_days: "30" })).toBe(0);
    expect(days({ transcripts_days: "30" })).toBe(30);
    expect(days({ transcripts_days: "99999" })).toBe(3650);
    for (const keys of [{}, { transcripts: "keep" }]) {
      expect(days(keys)).toBeNull();
      expect(warned(keys)).toBe(0);
    }
    for (const keys of [
      { transcripts: "none" },
      { transcripts: ["off"] },
      { transcripts_days: "0" },
      { transcripts_days: "-1" },
      { transcripts_days: "1.5" },
      { transcripts_days: "7d" },
    ]) {
      expect(days(keys), JSON.stringify(keys)).toBeNull();
      expect(warned(keys), JSON.stringify(keys)).toBe(1);
    }
    expect(RecordConfig.transcriptDaysOf({ error: "line 1" })).toBeNull();
  });
});

describe("a role's guide (GET /record/guide)", () => {
  it("is checked without the engine, as a start asks before it's recorded: a role's name, a branch with commits (GET /record/guide/check)", async () => {
    const said = (f: () => void): string => {
      try {
        f();
        return "ok";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    const out = await withCollab((access) => {
      // collab-world's engine answers nothing: a check that read a file would fail otherwise.
      const empty = said(() => RecordGuide.checkGuide(access, "lead"));
      push(access, ZERO, A, T0);
      return {
        empty,
        named: said(() => RecordGuide.checkGuide(access, "lead")),
        bad: said(() => RecordGuide.checkGuide(access, "../lead")),
      };
    });
    expect(out).toEqual({
      empty: "its repository has no commits yet",
      named: "ok",
      bad: "role: a file's name in the roles folder",
    });
  });

  it("lists the roles a start could name, each as a start would read it (GET /record/roles)", async () => {
    const files: Readonly<Record<string, string | null>> = {
      "program-lead.md": "# Lead\n",
      "worker.md": "---\nmodel: claude-sonnet-5-5\neffort: high\n---\n# Work\n",
      "broken.md": "---\neffort: very high\n---\n",
      "huge.md": null,
      "README.md": "# What's here\n",
      "notes.txt": "x",
      "a b.md": "x",
    };
    const calls: string[] = [];
    const holding = (there: boolean): Engine.Port => ({
      ...noEngine,
      code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
        calls.push(action);
        const p = params as { paths?: string[] };
        return Promise.resolve(
          (action === "tree"
            ? there
              ? {
                  ok: true,
                  value: {
                    entries: [
                      ...Object.keys(files).map((name) => ({
                        name,
                        path: "roles/" + name,
                        type: "blob",
                      })),
                      { name: "old.md", path: "roles/old.md", type: "tree" },
                    ],
                    truncated: false,
                  },
                }
              : { ok: false, status: 404, message: "directory not found" }
            : {
                ok: true,
                value: {
                  files: (p.paths ?? []).map((path) => ({
                    path,
                    oid: "e".repeat(40),
                    text: files[path.slice("roles/".length)] ?? null,
                  })),
                },
              }) as Engine.Answer<T>,
        );
      },
    });
    const out = await withCollab(async (access) => {
      const list = (there: boolean) =>
        RecordGuide.roles(withEngine(access, holding(there)), {
          subject: { accountId: OWNER },
        } as Parameters<typeof RecordGuide.roles>[1]);
      const empty = await list(true);
      push(access, ZERO, A, T0);
      return { empty, none: await list(false), listed: await list(true) };
    });
    expect(out.empty).toEqual({
      folder: "roles",
      commit: null,
      roles: [],
      more: false,
    });
    expect(out.none).toMatchObject({ commit: A, roles: [] });
    const role = (name: string, rest: object = {}) => ({
      role: name,
      path: "roles/" + name + ".md",
      model: null,
      effort: null,
      wrong: null,
      ...rest,
    });
    expect(out.listed.roles).toEqual([
      role("broken", {
        wrong: expect.stringContaining(
          'roles/broken.md asks for "very high" effort, which isn\'t a level',
        ) as string,
      }),
      role("huge", {
        wrong: "roles/huge.md isn't text githost can read",
      }),
      role("program-lead"),
      role("worker", { model: "claude-sonnet-5-5", effort: "high" }),
    ]);
    // One folder read without roles, and two calls for any number of them.
    expect(calls).toEqual(["tree", "tree", "blobs"]);
  });

  it("reads roles: as a plain relative folder, else the convention's", () => {
    const folder = (roles: unknown): string | null =>
      RecordConfig.rolesOf({ keys: { roles }, warnings: [] });
    expect(folder("team")).toBe("team");
    expect(folder("./team/roles/")).toBe("team/roles");
    for (const bad of ["../up", "/abs", "a b", "a/../b", ["team"], undefined])
      expect(folder(bad), String(bad)).toBeNull();
  });

  it("imports the first few @paths on their own lines: each once, none in a fence, none outside the repository", () => {
    const paths = RecordGuide.importLines(
      [
        "@a.md",
        "see @b.md",
        "```",
        "@c.md",
        "```",
        "@../d.md",
        "@~/e.md",
        "@./f.md",
        "@g.md",
        "@a.md",
        "@h.md",
        "@i.md",
      ].join("\n"),
    ).flatMap((l) => (l.path === undefined ? [] : [l.path]));
    expect(paths).toEqual(["a.md", "f.md", "g.md", "h.md"]);
  });

  it("reads the program's AGENTS.md, and a CLAUDE.md as Claude Code would: alone, importing AGENTS.md, or after it", () => {
    const read = new Map<string, string | null>([
      ["style.md", "Write plainly.\n"],
    ]);
    const program = (agents: string | null, claude: string | null) => {
      const tops = RecordGuide.agentFiles(agents, claude);
      return {
        files: tops.map((t) => t.name),
        imports: RecordGuide.importsOf(tops),
        text: RecordGuide.programOf(tops, read),
      };
    };
    expect(program(null, null)).toEqual({ files: [], imports: [], text: null });
    // AGENTS.md alone, its import in place.
    expect(program("# Rules\n@style.md\n", null)).toEqual({
      files: ["AGENTS.md"],
      imports: ["style.md"],
      text: "# Rules\nWrite plainly.\n",
    });
    // A CLAUDE.md alone, as before AGENTS.md: read in its place.
    expect(program(null, "# Old\n@style.md\n").text).toBe(
      "# Old\nWrite plainly.\n",
    );
    // A CLAUDE.md that imports AGENTS.md: AGENTS.md in its place, read once, its own imports too.
    expect(program("# Rules\n@style.md\n", "@AGENTS.md\n")).toEqual({
      files: ["AGENTS.md", "CLAUDE.md"],
      imports: ["style.md"],
      text: "# Rules\nWrite plainly.\n",
    });
    // An AGENTS.md that imports CLAUDE.md: CLAUDE.md in its place, not again after it.
    expect(program("# Rules\n@CLAUDE.md\n", "# Theirs\n").text).toBe(
      "# Rules\n# Theirs\n",
    );
    // Someone else's CLAUDE.md with content of its own: after AGENTS.md, not lost.
    expect(program("# Rules\n", "# Theirs\n").text).toBe(
      "# Rules\n\n# Theirs\n",
    );
  });

  it("reads a program's kit from .githost/settings.json and mcp.json, refusing one that isn't what Claude Code takes", () => {
    expect(RecordGuide.kitOf(null, null)).toBeNull();
    const servers = {
      "cloudflare-docs": {
        type: "http",
        url: "https://docs.mcp.cloudflare.com/mcp",
      },
    };
    expect(
      RecordGuide.kitOf(
        '{"env":{"A":"1"}}',
        JSON.stringify({ mcpServers: servers }),
      ),
    ).toEqual({ settings: { env: { A: "1" } }, mcpServers: servers });
    expect(RecordGuide.kitOf(null, "{}")).toEqual({ mcpServers: {} });
    for (const [settings, mcp, says] of [
      ["{", null, /settings\.json isn't JSON/],
      ["[]", null, /settings\.json is a JSON object/],
      [null, '{"mcpServers":[]}', /mcpServers is an object/],
      [null, '{"mcpServers":{"githost":{}}}', /not githost/],
      [null, '{"mcpServers":{"a b":{}}}', /server's name/],
      [null, '{"mcpServers":{"a":"x"}}', /a is an object/],
      ['{"x":"' + "y".repeat(40_000) + '"}', null, /at most 32 KB/],
    ] as const)
      expect(
        () => RecordGuide.kitOf(settings, mcp),
        String(settings) + String(mcp),
      ).toThrow(says);
  });

  it("takes a role's model and effort from its front matter, which its agents aren't given; one that isn't a word is refused, naming the file", () => {
    const path = "roles/lead.md";
    expect(
      RecordGuide.roleOf(
        path,
        "---\ndescription: Leads\nmodel: claude-opus-5-5\neffort: high\n---\n# Lead\n",
      ),
    ).toEqual({
      text: "# Lead\n",
      runsOn: { model: "claude-opus-5-5", effort: "high" },
    });
    expect(RecordGuide.roleOf(path, "# Lead\n")).toEqual({
      text: "# Lead\n",
      runsOn: { model: null, effort: null },
    });
    expect(() =>
      RecordGuide.roleOf(path, "---\neffort: very high\n---\n"),
    ).toThrow(
      /roles\/lead\.md asks for "very high" effort, which isn't a level\. Change it in the file/,
    );
  });

  it("is cut on a line, never inside a character, with the note saying so", () => {
    const note = "[cut]";
    expect(RecordGuide.capped("short\n", 100, note)).toEqual({
      text: "short\n",
      cut: false,
    });
    const long = RecordGuide.capped("é".repeat(40) + "\nnext", 50, note);
    expect(long.cut).toBe(true);
    expect(new TextEncoder().encode(long.text).length).toBeLessThanOrEqual(50);
    expect(long.text).toMatch(/^é+\n\n\[cut\]$/);
  });
});

describe("a repository's devcontainer.json (GET /record/devcontainer)", () => {
  /** An engine holding `files` (path to text; null: too large to read) at every commit, and the calls. */
  const holding = (
    access: Repo.ContextAccess,
    files: Readonly<Record<string, string | null>>,
    calls: string[],
  ): Repo.ContextAccess => {
    const engine: Engine.Port = {
      ...noEngine,
      code<T>(_g: Granted, action: CodeAction, params: Engine.Params) {
        const p = params as { paths?: string[]; path?: string };
        calls.push(action + " " + (p.paths?.join(",") ?? p.path ?? ""));
        if (action === "blobs")
          return Promise.resolve({
            ok: true,
            value: {
              files: (p.paths ?? []).map((path) =>
                path in files
                  ? { path, oid: "e".repeat(40), text: files[path] ?? null }
                  : { path, oid: null },
              ),
            },
          } as Engine.Answer<T>);
        if (action === "tree") {
          const entries = Object.keys(files)
            .filter((f) => f.startsWith(p.path + "/"))
            .map((path) => ({ path, type: "blob" }));
          return Promise.resolve(
            (entries.length === 0
              ? { ok: false, status: 404, message: "directory not found" }
              : {
                  ok: true,
                  value: { entries, truncated: false, total: entries.length },
                }) as Engine.Answer<T>,
          );
        }
        return Promise.reject(new Error("unexpected " + action));
      },
    };
    return {
      ...access,
      context: {
        ...access.context,
        ports: { ...access.context.ports, engine },
      },
    };
  };

  const read = async (
    files: Readonly<Record<string, string | null>>,
    path: string | null = null,
  ) =>
    await withCollab(async (plain) => {
      const calls: string[] = [];
      push(plain, ZERO, A, T0);
      const access = holding(plain, files, calls);
      try {
        const got = await RecordDevcontainer.devcontainer(access, 1, path);
        return { got, calls };
      } catch (error) {
        return { got: String(error), calls };
      }
    });

  it("reads .devcontainer/devcontainer.json first, then .devcontainer.json, in one engine call", async () => {
    const both = await read({
      ".devcontainer/devcontainer.json": '{"postCreateCommand": "a"}',
      ".devcontainer.json": '{"postCreateCommand": "b"}',
    });
    expect(both.calls).toEqual([
      "blobs .devcontainer/devcontainer.json,.devcontainer.json",
    ]);
    expect(both.got).toMatchObject({
      devcontainer: {
        path: ".devcontainer/devcontainer.json",
        commit: A,
        postCreateCommand: "a",
      },
    });
    const root = await read({
      ".devcontainer.json": '{"hostRequirements": {"memory": "8gb"}}',
    });
    expect(root.got).toMatchObject({
      devcontainer: { path: ".devcontainer.json" },
      size: "standard-3",
    });
  });

  it("falls back to the first named one, in at most three engine calls, and answers null with none", async () => {
    const named = await read({
      ".devcontainer/web/devcontainer.json": '{"postStartCommand": "w"}',
      ".devcontainer/api/devcontainer.json": '{"postStartCommand": "a"}',
    });
    expect(named.calls).toEqual([
      "blobs .devcontainer/devcontainer.json,.devcontainer.json",
      "tree .devcontainer",
      "blobs .devcontainer/api/devcontainer.json",
    ]);
    expect(named.got).toMatchObject({
      devcontainer: { path: ".devcontainer/api/devcontainer.json" },
    });
    const none = await read({ "README.md": "hi" });
    expect(none.got).toBeNull();
    expect(none.calls).toHaveLength(2);
  });

  it("costs rows of its own a fixed few, and writes none (docs/contributing/runners.md: a start ≤ 20 R)", async () => {
    // Rows per use: the read's own statements, at its worst layout (a named config: three engine
    // calls). The default branch's ref (1), and each engine call's grant reads the live packs (1 each
    // here: live state, which pack upkeep bounds, never history). The request's per-wake floor is the
    // route's, counted by the rows suite; this holds what the read adds to a start.
    const rows = await withCollab(async (plain) => {
      push(plain, ZERO, A, T0);
      const cursors: { rowsRead: number; rowsWritten: number }[] = [];
      const sql = plain.context.sql;
      const counted = new Proxy(sql, {
        get(target, key, receiver) {
          if (key !== "exec")
            return Reflect.get(target, key, receiver) as unknown;
          return (...args: Parameters<typeof sql.exec>) => {
            const cursor = target.exec(...args);
            cursors.push(cursor);
            return cursor;
          };
        },
      });
      const access = holding(
        { ...plain, context: { ...plain.context, sql: counted } },
        { ".devcontainer/api/devcontainer.json": "{}" },
        [],
      );
      await RecordDevcontainer.devcontainer(access, 1, null);
      return {
        read: cursors.reduce((s, c) => s + c.rowsRead, 0),
        written: cursors.reduce((s, c) => s + c.rowsWritten, 0),
      };
    });
    expect(rows.read).toBeLessThanOrEqual(4);
    expect(rows.written).toBe(0);
  });

  it("reads a path asked for, refusing one Codespaces wouldn't read or that isn't there", async () => {
    const files = {
      ".devcontainer/devcontainer.json": "{}",
      ".devcontainer/py/devcontainer.json": '{"postCreateCommand": "p"}',
    };
    expect(
      (await read(files, ".devcontainer/py/devcontainer.json")).got,
    ).toMatchObject({ devcontainer: { postCreateCommand: "p" } });
    expect((await read(files, "src/devcontainer.json")).got).toContain("path:");
    expect((await read(files, ".devcontainer.json")).got).toContain(
      "there's no .devcontainer.json",
    );
  });

  /** Read for an agent of `ownerId`, whom the Tenant gives `role` here, in a private repository. */
  const readFor = async (
    ownerId: number,
    role: "read" | "write" | null,
    parentId: number | null = null,
  ) =>
    await withCollab(async (plain) => {
      const calls: string[] = [];
      push(plain, ZERO, A, T0);
      const text =
        '{"postCreateCommand": "make", "containerEnv": {"A": "1"}, "hostRequirements": {"cpus": 4}}';
      const held = holding(plain, { ".devcontainer.json": text }, calls);
      const access: Repo.ContextAccess = {
        ...held,
        context: {
          ...held.context,
          entity: { ...held.context.entity, visibility: "private", parentId },
          ports: {
            ...held.context.ports,
            tenant: {
              ...held.context.ports.tenant,
              role: () =>
                Promise.resolve({
                  role,
                  inside: role !== null,
                  epoch: 1,
                  refs: [],
                  paths: [],
                  countsAs: null,
                  cappedBy: null,
                  grantVersion: null,
                  stopped: null,
                  teams: [],
                  grant: null,
                }),
              grant: (_home, accountId) =>
                Promise.resolve({
                  accountId,
                  version: 0,
                  grant: null,
                  stopped: null,
                  stoppedBy: null,
                  resumedAt: null,
                  retiredAt: null,
                }),
            },
          },
        },
      };
      try {
        const got = await RecordDevcontainer.devcontainerFor(
          access,
          OWNER,
          { accountId: 44, ownerId },
          null,
        );
        return { got, calls };
      } catch (error) {
        return {
          got: error instanceof HttpError ? error.status : String(error),
          calls,
        };
      }
    });

  it("is applied for an agent whose owner owns the repository", async () => {
    expect((await readFor(OWNER, "read")).got).toMatchObject({
      devcontainer: { recovery: false, postCreateCommand: "make" },
      size: "standard-4",
    });
  });

  it.each([
    // A stranger gives a role on their own repository with nothing for its holder to accept.
    ["anyone else's agent, even one given write here", OWNER + 1, null],
    // A fork's files are its parent's, whoever made the fork.
    ["its owner's own agent in a fork", OWNER, 7],
  ])(
    "is withheld from %s: no command, environment, size or image",
    async (_who, ownerId, parentId) => {
      const { got } = await readFor(ownerId, "write", parentId);
      expect(got).toEqual({
        devcontainer: {
          path: ".devcontainer.json",
          commit: A,
          hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
          recovery: true,
          containerEnv: {},
          remoteEnv: {},
          features: {},
          waitFor: "updateContentCommand",
          notes: [
            expect.stringContaining(
              parentId === null
                ? "someone other than the agent's owner"
                : "is a fork",
            ) as string,
          ],
        },
      });
    },
  );

  it("isn't read at all for an agent that can't read the repository, though its starter can", async () => {
    // The agent of another owner, with no role: the repository is private, so it isn't there for it.
    const { got, calls } = await readFor(OWNER + 1, null);
    expect(got).toBe(404);
    expect(calls).toEqual([]);
  });

  it("starts a broken or unreadable file as a recovery, saying why", async () => {
    const broken = await read({ ".devcontainer.json": "{ nope" });
    expect(broken.got).toMatchObject({ devcontainer: { recovery: true } });
    const large = await read({ ".devcontainer.json": null });
    expect(large.got).toMatchObject({ devcontainer: { recovery: true } });
  });
});
