// A run's step that ends many jobs at once: what it reads, and that each is ended as one alone is.
import { describe, expect, it } from "vitest";
import {
  A,
  type World,
  ZERO,
  drive,
  ends,
  jobsNow,
  pushed,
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

  it("reads as much for each job however many there are", async () => {
    const reads: number[] = [];
    for (const n of [50, 200]) {
      const w = await failed(n);
      reads.push((await rowsOf(w.stub, () => drive(w))).read);
    }
    const [few = 0, many = 0] = reads;
    // Four times the jobs; a step that read every job for each one ended would read sixteen.
    expect(many, `${String(few)} for 50, ${String(many)} for 200`).toBeLessThan(
      few * 5,
    );
  });
});
