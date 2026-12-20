// What CI's background work reads and writes, held to what each message type declares: the pump, at
// two sizes of what's in flight, and the batches that expire artifacts and fire schedules.
import { describe, expect, it } from "vitest";
import { policies } from "../src/ci/ci-actor.ts";
import * as CiArtifactsOps from "../src/ci/ci-artifacts-ops.ts";
import * as CiDefaultOps from "../src/ci/ci-default-ops.ts";
import * as CiPumpOps from "../src/ci/ci-pump-ops.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  A,
  type World,
  ZERO,
  drive,
  pushed,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { workflow } from "./fixtures/planner-fake.ts";
import { rowsOf } from "./rows-of.ts";

/** What `act` read and wrote, run in the repository's object. */
const used = (w: World, act: (c: Repo.Context) => unknown) =>
  rowsOf(w.stub, () =>
    withAccess(w, async ({ context }) => {
      await act(context);
    }),
  );

const exec = (w: World, q: string, ...args: (string | number)[]) =>
  withAccess(w, ({ context }) => {
    context.sql.exec(q, ...args);
  });

/** Rows `n` at a time, for seeding. */
const N =
  "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ";

/** That `rows` is within `type`'s limit for `items`. */
function within(
  type: keyof typeof policies,
  rows: { read: number; written: number },
  items: number,
): void {
  const ceiling = policies[type].rows;
  if (ceiling?.each === undefined) throw new Error(type + ": no ceiling");
  expect(rows.read, type + " read").toBeLessThanOrEqual(
    ceiling.read + ceiling.each.read * items,
  );
  expect(rows.written, type + " written").toBeLessThanOrEqual(
    ceiling.written + ceiling.each.written * items,
  );
}

/** A run of `n` jobs, none given a place yet. */
async function waiting(n: number): Promise<World> {
  const w = await world();
  w.places = 0;
  w.files = [
    workflow({
      jobs: {
        test: { matrix: Array.from({ length: n }, (_, i) => String(i)) },
      },
    }),
  ];
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  return w;
}

describe("a ci/pump's rows", () => {
  it("ending jobs gone silent: within its limit, and each run settled once", async () => {
    const reads: number[] = [];
    for (const n of [50, 200]) {
      const w = await waiting(n);
      await exec(
        w,
        "UPDATE ci_job_plans SET phase = 'running', seen_at = 1 WHERE job_id IN (SELECT job_id FROM ci_job_plans ORDER BY job_id LIMIT 16)",
      );
      const r = await used(w, (c) => CiPumpOps.pump(c, Date.now() + 600_000));
      reads.push(r.read);
      // The rest in flight, the 16 ended.
      within("ci/pump", r, n + 16 * 16);
    }
    const [few = 0, many = 0] = reads;
    // Four times the run: one that settled it for each job ended read about twice as much again.
    expect(many, `${String(few)}, ${String(many)}`).toBeLessThan(few * 1.5);
  });

  it("giving places and starting: within its limit", async () => {
    for (const n of [10, 200]) {
      const w = await waiting(n);
      w.places = 300;
      let at = Date.now();
      for (let i = 0; i < 2; i++) {
        const r = await used(w, (c) => CiPumpOps.pump(c, (at += 600_000)));
        // In flight, given places, and started.
        within("ci/pump", r, 2 * n + 10 * 3);
      }
    }
  });
});

describe("ci/expire-artifacts' rows", () => {
  it("are a batch's, however many are due", async () => {
    for (const n of [150, 600]) {
      const w = await world();
      await exec(
        w,
        N +
          "INSERT INTO ci_artifacts (repo_id, run_id, attempt, job_id, name, bytes, state, created_at, updated_at, expires_at) " +
          "SELECT 1, 1, 1, 1, 'a' || i, 1, CASE WHEN i % 2 = 0 THEN 'ready' ELSE 'uploading' END, 1, 1, i FROM n",
        n,
      );
      const r = await used(w, (c) =>
        CiArtifactsOps.receiveExpiry(c, Date.now()),
      );
      within("ci/expire-artifacts", r, CiArtifactsOps.EXPIRE_BATCH);
    }
  });
});

describe("ci/schedule's rows", () => {
  it("are so much for each schedule due", async () => {
    for (const n of [10, 50]) {
      const w = await world();
      await exec(
        w,
        N +
          "INSERT INTO ci_schedules (path, cron, timezone, actor_id, act, next_at) SELECT 'w' || i, '0 0 * * *', '', 11, 1, 5 FROM n",
        n,
      );
      await exec(
        w,
        "INSERT OR REPLACE INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL)",
        A,
      );
      await exec(
        w,
        "UPDATE ci_default_state SET armed = 5, active_at = ? WHERE id = 1",
        Date.now(),
      );
      const r = await used(w, (c) => {
        CiDefaultOps.fireDue(c, { type: "ci/schedule", due: 5 }, Date.now());
      });
      within("ci/schedule", r, n);
    }
  });
});

describe("ci/learn's rows", () => {
  it("are the same however many workflows had files that are gone", async () => {
    const reads: number[] = [];
    for (const n of [50, 500]) {
      const w = await world();
      w.files = [workflow({ jobs: { build: {} } })];
      // Workflows once on the branch: what they asked was cleared when their files went.
      await exec(
        w,
        N +
          "INSERT INTO ci_workflows (path, name, created_at, updated_at) SELECT 'gone' || i, 'Gone', 1, 1 FROM n",
        n,
      );
      await pushed(w, "refs/heads/main", ZERO, A);
      const r = await used(w, (c) =>
        CiDefaultOps.receiveLearn(c, { type: "ci/learn" }, Date.now()),
      );
      within("ci/learn", r, 2);
      reads.push(r.read);
    }
    const [few = 0, many = 0] = reads;
    expect(many, `${String(few)}, ${String(many)}`).toBeLessThanOrEqual(
      few + 5,
    );
  });
});
