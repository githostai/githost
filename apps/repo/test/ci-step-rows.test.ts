// A run's step that ends many jobs at once: what it reads, and that each is ended as one alone is.
import { describe, expect, it } from "vitest";
import { policies } from "../src/ci/ci-actor.ts";
import * as CiStepOps from "../src/ci/ci-step-ops.ts";
import {
  A,
  B,
  type World,
  ZERO,
  drive,
  ends,
  jobsNow,
  pushed,
  step,
  runNow,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { workflow } from "./fixtures/planner-fake.ts";
import { rowsOf } from "./rows-of.ts";

/** A build that failed, `n` jobs that needed it, one that needed those, and one that always runs. */
async function failed(n: number): Promise<World> {
  const w = await world();
  w.files = [
    workflow({
      jobs: {
        build: {},
        test: {
          needs: ["build"],
          matrix: Array.from({ length: n }, (_, i) => String(i)),
        },
        deploy: { needs: ["test"] },
        clean: { needs: ["build", "deploy"], always: true },
      },
    }),
  ];
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  expect(w.started).toHaveLength(1);
  await ends(w, w.started[0]?.jobId ?? 0, "failure");
  return w;
}

/** How many events of each kind the run's jobs recorded, and the most any one job did. */
const events = (w: World) =>
  withAccess(w, ({ context }) =>
    context.sql
      .exec<{ type: string; jobs: number; most: number }>(
        "SELECT type, COUNT(*) AS jobs, MAX(n) AS most FROM (SELECT type, COUNT(*) AS n FROM repo_events " +
          "WHERE type IN ('jobs.completed', 'checks.completed', 'runs.completed') " +
          "GROUP BY type, subject_id) GROUP BY type ORDER BY type",
      )
      .toArray(),
  );

describe("a step that skips many jobs", () => {
  it("ends each once, starts what always runs, and the run goes on until that's over", async () => {
    const w = await failed(50);
    await drive(w);
    const jobs = await jobsNow(w);
    expect(jobs["test (0)"]?.conclusion).toBe("skipped");
    expect(jobs["test (49)"]?.conclusion).toBe("skipped");
    expect(jobs["deploy"]?.conclusion).toBe("skipped");
    expect(w.started).toHaveLength(2);
    expect(await runNow(w)).toMatchObject({ status: "in_progress" });
    expect(await events(w)).toEqual([
      { type: "checks.completed", jobs: 52, most: 1 },
      { type: "jobs.completed", jobs: 52, most: 1 },
    ]);
    await ends(w, w.started[1]?.jobId ?? 0);
    await drive(w);
    expect(await runNow(w)).toMatchObject({
      status: "completed",
      conclusion: "failure",
    });
    expect(await events(w)).toEqual([
      { type: "checks.completed", jobs: 53, most: 1 },
      { type: "jobs.completed", jobs: 53, most: 1 },
      { type: "runs.completed", jobs: 1, most: 1 },
    ]);
  });
});

type Jobs = NonNullable<Parameters<typeof workflow>[0]["jobs"]>;

/** A run of `jobs`, the first started of which ended as `conclusion`, its next step to come. */
async function after(
  jobs: Jobs,
  conclusion: "success" | "failure",
  outputs?: Readonly<Record<string, string>>,
): Promise<World> {
  const w = await world();
  w.files = [workflow({ jobs })];
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  await ends(w, w.started[0]?.jobId ?? 0, conclusion, outputs);
  return w;
}

/** One step of the run, by itself: what it read and wrote. */
const stepped = (w: World) =>
  rowsOf(w.stub, () =>
    withAccess(w, ({ context }) => {
      const { runId } = context.sql
        .exec<{ runId: number }>("SELECT MAX(run_id) AS runId FROM ci_runs")
        .one();
      return CiStepOps.step(context, { type: "ci/step", runId }, Date.now());
    }),
  );

const values = (n: number) => Array.from({ length: n }, (_, i) => String(i));
const needing = (n: number): Jobs => ({
  build: {},
  test: { needs: ["build"], matrix: values(n) },
});
const quarter = (n: number) => Math.ceil(n / 4);

describe("a ci/step's rows", () => {
  // Each with what it counts for a matrix of `n`: the jobs read and started, by fours, and those
  // ended or made.
  const cases: readonly {
    readonly name: string;
    readonly run: (n: number) => Promise<World>;
    readonly items: (n: number) => number;
    /** How many times the rows four times the jobs may read, where it isn't under five. */
    readonly grows?: number;
  }[] = [
    {
      name: "ending a matrix",
      run: (n) => after(needing(n), "failure"),
      items: (n) => quarter(n + 1) + n,
    },
    {
      name: "starting one",
      run: (n) => after(needing(n), "success"),
      items: (n) => quarter(n + 1) + quarter(n),
    },
    {
      name: "starting one whose jobs share a concurrency group",
      run: (n) =>
        after(
          {
            build: {},
            test: {
              needs: ["build"],
              matrix: values(n),
              concurrency: { group: "g", cancelInProgress: false },
            },
          },
          "success",
        ),
      // The first runs, the last waits, and those between each gave way to the next.
      items: (n) => quarter(n + 1) + quarter(n) + n - 2,
    },
    {
      name: "starting one whose jobs wait in line for a group",
      run: (n) =>
        after(
          {
            build: {},
            test: {
              needs: ["build"],
              matrix: values(n),
              concurrency: {
                group: "g",
                cancelInProgress: false,
                queueMax: true,
              },
            },
          },
          "success",
        ),
      // Each counts the line in front of it, which is never longer than a hundred: so this many times at a hundred
      // jobs, and no more a job past them.
      grows: 8,
      items: (n) =>
        quarter(n + 1) +
        quarter(n) +
        values(n).reduce(
          (sum, _, i) => sum + Math.ceil(Math.max(i - 1, 0) / 50),
          0,
        ),
    },
    {
      name: "making a late one",
      run: (n) =>
        after(
          { build: {}, test: { needs: ["build"], matrix: "late" } },
          "success",
          { values: JSON.stringify(values(n)) },
        ),
      items: (n) => 1 + 1 + n + quarter(n),
    },
  ];
  for (const c of cases)
    it(`${c.name}: stay within its limit, and grow with the jobs`, async () => {
      const ceiling = policies["ci/step"].rows;
      if (ceiling?.each === undefined) throw new Error("no ceiling for each");
      const reads: number[] = [];
      for (const n of [25, 100]) {
        const used = await stepped(await c.run(n));
        reads.push(used.read);
        expect(used.read, `read, ${String(n)}`).toBeLessThanOrEqual(
          ceiling.read + ceiling.each.read * c.items(n),
        );
        expect(used.written, `written, ${String(n)}`).toBeLessThanOrEqual(
          ceiling.written + ceiling.each.written * c.items(n),
        );
      }
      const [few = 0, many = 0] = reads;
      // Four times the jobs: a step that read them all for each one would read sixteen.
      expect(many, `${String(few)}, ${String(many)}`).toBeLessThan(
        few * (c.grows ?? 5),
      );
    });

  it("stay within its limit when the planner has nothing to be asked", async () => {
    const ceiling = policies["ci/step"].rows;
    if (ceiling?.each === undefined) throw new Error("no ceiling for each");
    const w = await after(needing(100), "success");
    await drive(w);
    // Every job is running: nothing waits, so the step only reads them.
    const used = await stepped(w);
    expect(used.read).toBeLessThanOrEqual(
      ceiling.read + ceiling.each.read * quarter(101),
    );
  });

  it("count another push's run that a job of a shared group makes give way", async () => {
    const ceiling = policies["ci/step"].rows;
    if (ceiling?.each === undefined) throw new Error("no ceiling for each");
    const g = { group: "g", cancelInProgress: false };
    const n = 200;
    const w = await world();
    // A build that never ends, a large matrix waiting for it, and two jobs of one group.
    w.files = [
      workflow({
        jobs: {
          build: {},
          test: { needs: ["build"], matrix: values(n) },
          hold: { concurrency: g },
          wait: { concurrency: g },
        },
      }),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    // The next push's run: its jobs of the group end the first run's waiting one, and its own.
    await pushed(w, "refs/heads/main", A, B);
    await step(w);
    const used = await stepped(w);
    const jobs = n + 3;
    // Its jobs read and made ready, the two it stops, and both runs settled.
    const items = quarter(jobs + 1) + quarter(3) + 2 + 2 * quarter(jobs);
    expect(used.read, String(used.read)).toBeLessThanOrEqual(
      ceiling.read + ceiling.each.read * items,
    );
  });

  it("stay within its limit for a run that's over", async () => {
    const ceiling = policies["ci/step"].rows;
    if (ceiling?.each === undefined) throw new Error("no ceiling for each");
    const w = await after(needing(200), "failure");
    await drive(w);
    expect(await runNow(w)).toMatchObject({ status: "completed" });
    // Its plans are cleared.
    const used = await stepped(w);
    expect(used.read).toBeLessThanOrEqual(
      ceiling.read + ceiling.each.read * quarter(256),
    );
  });

  it("leave one job of a shared group running and the newest waiting", async () => {
    const w = await cases[2]?.run(25);
    if (w === undefined) throw new Error("no such case");
    await drive(w);
    const jobs = await jobsNow(w);
    expect(jobs["test (0)"]?.conclusion).toBe(null);
    expect(jobs["test (1)"]?.conclusion).toBe("cancelled");
    expect(jobs["test (23)"]?.conclusion).toBe("cancelled");
    expect(jobs["test (24)"]?.conclusion).toBe(null);
    expect(w.started).toHaveLength(2);
    expect(await runNow(w)).toMatchObject({ status: "in_progress" });
    expect(await events(w)).toEqual([
      { type: "checks.completed", jobs: 24, most: 1 },
      { type: "jobs.completed", jobs: 24, most: 1 },
    ]);
  });
});
