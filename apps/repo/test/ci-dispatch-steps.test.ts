// A dispatch with more jobs than one ci/dispatch step registers: what's read of it between two steps,
// what the rest of it finds, and how it ends when the rest can't start.
import { describe, expect, it } from "vitest";
import * as ActsSql from "../src/acts/acts-sql.ts";
import { policies } from "../src/ci/ci-actor.ts";
import * as CiDispatchOps from "../src/ci/ci-dispatch-ops.ts";
import * as CiJobsOps from "../src/ci/ci-jobs-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as MergeQueueOps from "../src/merge-queue/merge-queue-ops.ts";
import * as MergeSql from "../src/merge/merge-sql.ts";
import { actBy } from "./fixtures/acts.ts";
import {
  A,
  B,
  type World,
  ZERO,
  drive,
  forkPull,
  person,
  pushed,
  queued,
  rows,
  step,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { workflow } from "./fixtures/planner-fake.ts";
import { rowsOf } from "./rows-of.ts";

const path = (n: number): string => `.github/workflows/f${String(n)}.yml`;

/** A workflow of `jobs` jobs, `t (0)` and on: two of 200 are more than a step registers. */
const file = (n: number, jobs: number, group?: string) =>
  workflow(
    {
      ...(group === undefined
        ? {}
        : { concurrency: { group, cancelInProgress: true } }),
      jobs: {
        t: { matrix: Array.from({ length: jobs }, (_, i) => String(i)) },
      },
    },
    path(n),
  );

/** Every run, oldest first: its commit, its workflow, how it ended, and its jobs. */
const runs = (w: World) =>
  withAccess(w, ({ context }) =>
    context.sql
      .exec<{
        head: string;
        path: string;
        conclusion: string | null;
        jobs: number;
      }>(
        "SELECT r.head_oid AS head, w.path AS path, r.conclusion AS conclusion, " +
          "(SELECT COUNT(*) FROM ci_checks c WHERE c.run_id = r.run_id) AS jobs " +
          "FROM ci_runs r JOIN ci_workflows w ON w.workflow_id = r.workflow_id ORDER BY r.run_id",
      )
      .toArray()
      .map((r) => [r.head === A ? "A" : "B", r.path, r.conclusion, r.jobs]),
  );

/** How many events of each kind a run and its jobs recorded. */
const events = (w: World) =>
  withAccess(w, ({ context }) =>
    Object.fromEntries(
      context.sql
        .exec<{ type: string; n: number }>(
          "SELECT type, COUNT(*) AS n FROM repo_events WHERE type IN " +
            "('runs.requested', 'jobs.queued', 'checks.created') GROUP BY type",
        )
        .toArray()
        .map((r) => [r.type, r.n]),
    ),
  );

describe("a dispatch of more jobs than a step registers", () => {
  it("registers whole runs a step at a time, each once, and stays first in line until it's done", async () => {
    const w = await world();
    w.files = [file(0, 200), file(1, 200), file(2, 30)];
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    expect(await runs(w)).toEqual([["A", path(0), null, 200]]);
    expect(await rows(w)).toMatchObject([{ state: "pending", tries: 0 }]);
    expect(await queued(w)).toHaveLength(1);
    await step(w);
    expect(await runs(w)).toEqual([
      ["A", path(0), null, 200],
      ["A", path(1), null, 200],
      ["A", path(2), null, 30],
    ]);
    expect(await rows(w)).toMatchObject([{ state: "sent", error: null }]);
    expect(await queued(w)).toEqual([]);
    expect(await events(w)).toEqual({
      "runs.requested": 3,
      "jobs.queued": 430,
      "checks.created": 430,
    });
  });

  it("passes no required check, for a merge or the queue, until all of it is registered", async () => {
    const w = await world();
    // Both have a job named `t (0)`.
    w.files = [file(0, 200), file(1, 200)];
    const states = () =>
      withAccess(w, ({ context }) => {
        const contexts = ["t (0)"];
        const read = CiSql.checkStates(context.sql, A, contexts, []);
        const runner = CiSql.checkStates(context.sql, A, contexts, contexts);
        return [
          read.find((c) => c.context === "t (0)")?.state,
          runner.find((c) => c.context === "t (0)")?.state,
          MergeQueueOps.verdictOf(contexts, read),
        ];
      });
    const pass = (run: number) =>
      withAccess(w, (access) => {
        const { jobId } = access.context.sql
          .exec<{ jobId: number }>(
            "SELECT check_id AS jobId FROM ci_checks WHERE run_id = ? AND name = 't (0)'",
            run,
          )
          .one();
        CiJobsOps.reportJob(
          access,
          jobId,
          { status: "completed", conclusion: "success" },
          Date.now(),
        );
      });
    const ids = () =>
      withAccess(w, ({ context }) =>
        context.sql
          .exec<{ id: number }>("SELECT run_id AS id FROM ci_runs ORDER BY id")
          .toArray()
          .map((r) => r.id),
      );
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    await pass((await ids())[0] ?? 0);
    expect(await states()).toEqual(["pending", "pending", "pending"]);
    await step(w);
    // Now the second one's job is the newest of that name, and it hasn't run.
    expect(await states()).toEqual(["pending", "pending", "pending"]);
    await pass((await ids())[1] ?? 0);
    expect(await states()).toEqual(["success", "success", "success"]);
  });

  it("looks again at the merges that waited, when what was left registers nothing", async () => {
    const w = await world();
    w.files = [];
    await forkPull(w, person, {}, true); // a pull request here whose head is B
    await withAccess(w, ({ context }) =>
      MergeSql.putAutoMerge(
        context.sql,
        1,
        {
          method: "merge",
          commitTitle: null,
          commitMessage: null,
          enabledBy: person,
        },
        actBy(person),
        1,
      ),
    );
    const attempts = () =>
      withAccess(
        w,
        ({ context }) =>
          context.sql
            .exec("SELECT 1 FROM actor_queue WHERE type = 'merge/auto'")
            .toArray().length,
      );
    w.files = [file(0, 200), file(1, 200)];
    await pushed(w, "refs/heads/topic", ZERO, B);
    await step(w);
    expect(await attempts()).toBe(0);
    await withAccess(w, ({ context }) => {
      const at = { path: path(1), name: "f1" };
      CiRunsSql.registerWorkflow(context.sql, w.repoId, at, 1);
      CiRunsSql.setWorkflowState(
        context.sql,
        path(1),
        "disabled_manually",
        null,
        2,
      );
    });
    await step(w);
    expect((await rows(w)).at(-1)).toMatchObject({ state: "sent" });
    expect(await runs(w)).toEqual([["B", path(0), null, 200]]);
    expect(await attempts()).toBe(1);
  });

  it("keeps a newer push's runs, which wait for the older's to be registered", async () => {
    const w = await world();
    w.files = [file(0, 200, "zero"), file(1, 200, "one")];
    await pushed(w, "refs/heads/main", ZERO, A);
    await pushed(w, "refs/heads/main", A, B);
    await step(w);
    expect(await runs(w)).toEqual([["A", path(0), null, 200]]);
    await step(w);
    await step(w);
    expect(await runs(w)).toEqual([
      ["A", path(0), "cancelled", 200],
      ["A", path(1), "cancelled", 200],
      ["B", path(0), null, 200],
      ["B", path(1), null, 200],
    ]);
    expect((await rows(w)).map((r) => r.state)).toEqual(["sent", "sent"]);
  });

  it("ends with its merge group, and its runs with it", async () => {
    const w = await world();
    const ref = "refs/heads/gh-readonly-queue/main/pr-1-" + A;
    w.files = [file(0, 200), file(1, 200)];
    await withAccess(w, ({ context }) => {
      const { sql } = context;
      sql.exec("INSERT INTO refs (name, oid) VALUES (?, ?)", ref, B);
      CiDispatchOps.groupBuilt(
        sql,
        { ref, head: B, baseRef: "refs/heads/main", baseSha: A },
        ActsSql.select(sql, ActsSql.put(sql, actBy(person))),
        Date.now(),
      );
    });
    await step(w);
    await withAccess(w, (access) => {
      const { sql, storage } = access.context;
      storage.transactionSync(() => {
        sql.exec("DELETE FROM refs WHERE name = ?", ref);
        CiDispatchOps.groupGone(access, ref, Date.now());
      });
    });
    await drive(w);
    expect(await runs(w)).toEqual([["B", path(0), "cancelled", 200]]);
    expect((await rows(w)).map((r) => r.state).sort()).toEqual([
      "cancelled",
      "sent",
    ]);
    expect(w.started).toEqual([]);
  });

  it("shows a failed run when the rest of it can't be planned", async () => {
    const w = await world();
    w.files = [file(0, 200), file(1, 200)];
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    await withAccess(w, ({ context }) => {
      context.sql.exec("UPDATE ci_dispatches SET created_at = 1");
    });
    await step(w);
    expect(await runs(w)).toEqual([
      ["A", path(0), null, 200],
      ["A", ".github/workflows", "failure", 1],
    ]);
    const [ended] = await rows(w);
    expect(ended?.state).toBe("sent");
    expect(ended?.error).toContain("6 hours");
    expect(await queued(w)).toEqual([]);
  });

  it("says once what's wrong with a workflow that can't run", async () => {
    const w = await world();
    w.files = [
      workflow({ error: "it has no jobs" }, path(0)),
      file(1, 200),
      file(2, 200),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    await step(w);
    expect(await runs(w)).toEqual([
      ["A", path(0), "failure", 1],
      ["A", path(1), null, 200],
      ["A", path(2), null, 200],
    ]);
  });
});

describe("an older push's run that's registered after a newer one's", () => {
  /** An older push whose planning failed once, and a newer one whose run has the group by then. */
  const late = async (cancelInProgress: boolean, queueMax = false) => {
    const w = await world();
    w.files = [
      workflow(
        {
          concurrency: { group: "deploy", cancelInProgress, queueMax },
          jobs: { one: {}, two: {} },
        },
        path(0),
      ),
    ];
    w.plannerDown = true;
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    w.plannerDown = false;
    await pushed(w, "refs/heads/main", A, B);
    await drive(w);
    expect(await runs(w)).toEqual([["B", path(0), null, 2]]);
    const again = await withAccess(
      w,
      ({ context }) =>
        context.sql
          .exec<{ at: number }>(
            "SELECT next_at AS at FROM ci_dispatches WHERE state = 'pending'",
          )
          .one().at,
    );
    await drive(w, again);
    return w;
  };

  for (const cancelInProgress of [false, true])
    it(`gives way to it, ${cancelInProgress ? "with" : "without"} cancel-in-progress`, async () => {
      const w = await late(cancelInProgress);
      expect(await runs(w)).toEqual([
        ["B", path(0), null, 2],
        ["A", path(0), "cancelled", 2],
      ]);
      // The newer one's two jobs run on, and the older one's never start.
      expect(w.started).toHaveLength(2);
      expect(w.cancelled).toEqual([]);
      const [newer, older] = await withAccess(w, ({ context }) =>
        [1, 2].map((id) => CiRunsSql.selectRun(context.sql, w.repoId, id)),
      );
      expect(newer?.cancelRequested).toBe(false);
      expect(older?.canceled).toEqual({ kind: "replaced", run: newer?.runId });
      expect((await rows(w)).map((r) => r.state)).toEqual(["sent", "sent"]);
    });

  it("waits behind it with queue: max", async () => {
    const w = await late(false, true);
    expect(await runs(w)).toEqual([
      ["B", path(0), null, 2],
      ["A", path(0), null, 2],
    ]);
    expect(w.started).toHaveLength(2);
  });
});

describe("a ci/dispatch step's rows", () => {
  it("stay within what's declared for each run and job", async () => {
    const { rows: ceiling } = policies["ci/dispatch"];
    if (ceiling?.each === undefined) throw new Error("no ceiling for each");
    const { each } = ceiling;
    const wrong = (n: number) => workflow({ error: "it has no jobs" }, path(n));
    const cases = [
      { name: "one job", files: [file(0, 1)], items: 4 },
      {
        name: "three small runs",
        files: [0, 1, 2].map((n) => file(n, 1)),
        items: 12,
      },
      { name: "a large run", files: [file(0, 200)], items: 203 },
      { name: "three that can't run", files: [0, 1, 2].map(wrong), items: 15 },
    ];
    for (const c of cases) {
      const w = await world();
      w.files = c.files;
      await pushed(w, "refs/heads/main", ZERO, A);
      const used = await rowsOf(w.stub, () => step(w));
      const most = {
        read: ceiling.read + each.read * c.items,
        written: ceiling.written + each.written * c.items,
      };
      expect(used.read, `${c.name}: read`).toBeLessThanOrEqual(most.read);
      expect(used.written, `${c.name}: written`).toBeLessThanOrEqual(
        most.written,
      );
    }
  });

  it("stay within it for a large run that gives way to a newer one", async () => {
    const { rows: ceiling } = policies["ci/dispatch"];
    if (ceiling?.each === undefined) throw new Error("no ceiling for each");
    const w = await world();
    w.files = [file(0, 200, "deploy")];
    w.plannerDown = true;
    await pushed(w, "refs/heads/main", ZERO, A);
    await step(w);
    w.plannerDown = false;
    await pushed(w, "refs/heads/main", A, B);
    await step(w);
    const [due] = await queued(w);
    const used = await rowsOf(w.stub, () => step(w, due));
    expect(await runs(w)).toEqual([
      ["B", path(0), null, 200],
      ["A", path(0), "cancelled", 200],
    ]);
    // The run and its jobs are made, then its jobs are ended.
    const items = 203 + 203;
    expect(used.read).toBeLessThanOrEqual(
      ceiling.read + ceiling.each.read * items,
    );
    expect(used.written).toBeLessThanOrEqual(
      ceiling.written + ceiling.each.written * items,
    );
  });
});
