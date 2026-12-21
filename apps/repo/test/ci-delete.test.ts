// Deleting a workflow run: what goes with it, what stays, and what its jobs said still counts.
import { HttpError } from "@githost/lib/http-error";
import * as AuditSql from "@githost/lib/audit-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import * as RepoSql from "../src/repo/repo-sql.ts";
import * as StoredSql from "../src/stored/stored-sql.ts";
import * as CiArtifactsOps from "../src/ci/ci-artifacts-ops.ts";
import * as CiDeleteOps from "../src/ci/ci-delete-ops.ts";
import * as CiLogsOps from "../src/ci/ci-logs-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import {
  A,
  B,
  type World,
  ZERO,
  drive,
  ends,
  jobsNow,
  personSeal,
  pushed,
  registered,
  runNow,
  says,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";

/** DELETE /ci/runs/:id as the owner. */
const deleted = async (w: World, runId: number): Promise<number> =>
  (
    await w.stub.fetch("https://repo/ci/runs/" + String(runId), {
      method: "DELETE",
      headers: { authorization: "Bearer " + (await personSeal()) },
    })
  ).status;

/** Every queued ci/drop-run step run, as the alarm would; then the R2 keys queued to go, taken. */
const dropped = (w: World): Promise<string[]> =>
  withAccess(w, ({ context }) => {
    const { sql } = context;
    for (;;) {
      const row = sql
        .exec<{ payload: string }>(
          "DELETE FROM actor_queue WHERE messageId = (SELECT messageId FROM actor_queue " +
            "WHERE type = 'ci/drop-run' LIMIT 1) RETURNING payload",
        )
        .toArray()[0];
      if (row === undefined) break;
      CiDeleteOps.dropRun(
        context,
        JSON.parse(row.payload) as CiDeleteOps.DropRunMessage,
        Date.now(),
      );
    }
    return sql
      .exec<{ payload: string }>(
        "DELETE FROM actor_queue WHERE type = 'releases/delete-objects' RETURNING payload",
      )
      .toArray()
      .flatMap((r) => (JSON.parse(r.payload) as { keys: string[] }).keys)
      .toSorted();
  });

const total = (sql: SqlStorage, dim: string, value: string): number =>
  sql
    .exec<{ n: number }>(
      "SELECT n FROM ci_run_counts WHERE dim = ? AND value = ?",
      dim,
      value,
    )
    .one().n;

describe("deleting a run", () => {
  it("takes the run and what it stored, gives the storage back, and says who did it", async () => {
    const w = await world();
    const r = await registered(w);
    // It's still going: refused, and nothing of it goes.
    expect(await deleted(w, r.runId)).toBe(403);
    const artifact = await withAccess(w, async (a) => {
      const s = await CiArtifactsOps.startArtifact(
        a,
        r.build,
        {
          name: "dist",
          bytes: 7,
          digest: null,
          retentionDays: undefined,
          overwrite: false,
        },
        Date.now(),
      );
      CiArtifactsOps.uploadStarted(a, r.build, s.artifactId, "u-1", Date.now());
      CiArtifactsOps.completeArtifact(
        a,
        r.build,
        s.artifactId,
        { uploadId: "u-1", size: 7 },
        Date.now(),
      );
      CiArtifactsOps.summaryPut(a, r.build, 3, Date.now());
      return s.artifactId;
    });
    await ends(w, r.build);
    await ends(w, r.test);
    await drive(w);
    const now = Date.now();
    const zipToken = await withAccess(w, async (a) => {
      CiLogsOps.logStored(a, r.build, { bytes: 5 }, now);
      const claim = await CiLogsOps.claimRunLogs(a, r.runId, undefined, now);
      if (claim.state !== "build") throw new Error("a ZIP to build");
      return claim.token;
    });

    const stored = await withAccess(
      w,
      (a) => RepoSql.selectStored(a.context.sql).bytes,
    );
    expect(await deleted(w, r.runId)).toBe(204);
    expect(await deleted(w, r.runId)).toBe(404);
    const prefix = CiLogsOps.logKey(w.repoId, r.build).replace(
      /logs\/\d+$/,
      "",
    );
    const gone = [
      prefix + "artifacts/" + String(artifact),
      prefix + "logs/" + String(r.build),
      prefix + "logs-zip/" + String(r.runId) + "/1",
      prefix + "summaries/" + String(r.build),
    ].toSorted();
    expect(await dropped(w)).toEqual(gone);
    await withAccess(w, (a) => {
      const { sql } = a.context;
      // Its bytes left the stored total, which is all the rows still say is kept.
      expect(RepoSql.selectStored(sql).bytes).toBe(stored - 7);
      expect(StoredSql.recount(sql).bytes).toBe(stored - 7);
      expect(
        CiArtifactsOps.listArtifacts(
          a,
          { runId: undefined, name: undefined },
          30,
          1,
          undefined,
        ),
      ).toMatchObject({ total: 0 });
      // The lists' totals no longer count it.
      for (const [dim, value] of [
        ["", ""],
        ["event", "push"],
        ["head", A],
        ["branch", "main"],
        ["status", "completed"],
        ["conclusion", "success"],
      ] as const)
        expect(total(sql, dim, value), dim).toBe(0);
      expect(
        AuditSql.lastEnded(sql, { kind: "repository", id: w.repoId }, "run"),
      ).toMatchObject({
        what: "run",
        on: { kind: "repository", id: w.repoId },
        before: { run: r.runId, number: 1, oid: A, conclusion: "success" },
        after: null,
      });
      // A download was building its ZIP meanwhile: what it wrote goes too.
      expect(() =>
        CiLogsOps.builtRunLogs(
          a,
          r.runId,
          1,
          { token: zipToken, bytes: 9 },
          Date.now(),
        ),
      ).toThrow(HttpError);
    });
    expect(await dropped(w)).toEqual([
      prefix + "logs-zip/" + String(r.runId) + "/1",
    ]);
    // A job of it that still reports is refused.
    expect((await says(w, r.test, { bytes: 1 }, "/log/stored")).status).toBe(
      403,
    );
  });

  it("never gives its number to another run", async () => {
    const w = await world();
    const r = await registered(w);
    await ends(w, r.build);
    await ends(w, r.test);
    await drive(w);
    expect(await deleted(w, r.runId)).toBe(204);
    await pushed(w, "refs/heads/main", A, B);
    await drive(w);
    const next = await runNow(w);
    expect(next.runNumber).toBe(2);
    expect(next.runId).not.toBe(r.runId);
  });

  it("leaves a failed run's required check failing, whatever passed before it", async () => {
    const w = await world();
    const state = () =>
      withAccess(
        w,
        ({ context }) =>
          CiSql.checkStates(context.sql, A, ["build"], ["build"]).find(
            (c) => c.context === "build",
          )?.state,
      );
    // It passes at a commit on one branch, then fails at the same commit on another.
    const first = await registered(w);
    await ends(w, first.build);
    await ends(w, first.test);
    await drive(w);
    expect(await state()).not.toBe("failure");
    await pushed(w, "refs/heads/other", ZERO, A);
    await drive(w);
    const run = await runNow(w);
    const jobs = await jobsNow(w);
    await ends(w, jobs["build"]?.id ?? 0, "failure");
    await ends(w, jobs["test"]?.id ?? 0);
    await drive(w);
    expect(run.runId).not.toBe(first.runId);
    expect(await state()).toBe("failure");
    expect(await deleted(w, run.runId)).toBe(204);
    await dropped(w);
    expect(await state()).toBe("failure");
    await withAccess(w, ({ context }) => {
      expect(
        CiRunsSql.selectRun(context.sql, w.repoId, first.runId),
      ).toBeDefined();
    });
  });

  it("leaves a run's newest attempt counting, not the one before it", async () => {
    const w = await world();
    const first = await registered(w);
    await ends(w, first.build, "failure");
    await ends(w, first.test);
    await drive(w);
    const states = () =>
      withAccess(w, ({ context }) =>
        [["build"], []].map(
          (byRunner) =>
            CiSql.checkStates(context.sql, A, ["build"], byRunner)[0]?.state,
        ),
      );
    expect(await states()).toEqual(["failure", "failure"]);
    const again = await w.stub.fetch(
      "https://repo/ci/runs/" + String(first.runId) + "/rerun-failed-jobs",
      {
        method: "POST",
        headers: { authorization: "Bearer " + (await personSeal()) },
        body: "{}",
      },
    );
    expect(again.status, await again.text()).toBe(201);
    // About to run again: it isn't deleted under its new attempt.
    expect(await deleted(w, first.runId)).toBe(403);
    await drive(w);
    const jobs = await jobsNow(w);
    expect(jobs["build"]?.id).not.toBe(first.build);
    await ends(w, jobs["build"]?.id ?? 0);
    await drive(w);
    expect(await states()).toEqual(["success", "success"]);
    expect(await deleted(w, first.runId)).toBe(204);
    await dropped(w);
    expect(await states()).toEqual(["success", "success"]);
  });
});
