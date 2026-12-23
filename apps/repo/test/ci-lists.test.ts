// The ci aspect's workflows, runs and jobs: what the reads return and how they page. Runs are made
// with CiRunsSql directly, as the trigger will make them, since no route makes one yet.
import * as EventsSql from "../src/events/events-sql.ts";
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actBy, byOf } from "./fixtures/acts.ts";
import * as Acts from "../src/acts/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { describe, expect, it } from "vitest";
import type * as Ci from "../src/ci/ci.ts";
import * as ArtifactsSql from "../src/ci/ci-artifacts-sql.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import { TEST_KEYS } from "./keys.ts";
import { rowsOf } from "./rows-of.ts";
import { testSeal } from "./seal.ts";

const HEAD = "a".repeat(40);
const AT = 1_765_000_000_000;
const person: Repo.Actor = { accountId: 11, ownerId: null };

async function fresh(name: string): Promise<DurableObjectStub<RepoDomain>> {
  const stub = env.RepoDomain.getByName(name) as DurableObjectStub<RepoDomain>;
  const seal = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const made = await stub.fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + seal },
    body: JSON.stringify({
      repoId: 1,
      ownerId: 11,
      tenantId: 11,
      name,
      visibility: "public",
    }),
  });
  expect(made.status).toBe(201);
  return stub;
}

/** Writes with the object's own SQL, in one transaction. */
const seed = <T>(
  stub: DurableObjectStub<RepoDomain>,
  fn: (sql: SqlStorage) => T,
): Promise<T> =>
  runInDurableObject(stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.transactionSync(() => fn(state.storage.sql)),
  );

/** An anonymous read: the repository is public. */
async function get<T>(
  stub: DurableObjectStub<RepoDomain>,
  path: string,
): Promise<{ status: number; body: T }> {
  const res = await stub.fetch("https://repo" + path);
  return { status: res.status, body: await res.json<T>() };
}

const run = (
  workflowId: number,
  over: Partial<CiRunsSql.RunInsert> = {},
): CiRunsSql.RunInsert => ({
  workflowId,
  title: null,
  event: "push",
  headOid: HEAD,
  headBranch: "main",
  actor: person,
  triggeringActor: person,
  status: "queued",
  pulls: [],
  act: Acts.NOBODY,
  noSecrets: null,
  ...over,
});

const finish = (sql: SqlStorage, runId: number, conclusion: Ci.Conclusion) =>
  sql.exec(
    "UPDATE ci_runs SET status = 'completed', conclusion = ? WHERE run_id = ?",
    conclusion,
    runId,
  );

describe("ci workflows, runs and jobs", () => {
  it("lists workflows and runs newest first, numbered per workflow, filtered by each key", async () => {
    const stub = await fresh("ci-runs-list");
    await seed(stub, (sql) => {
      const ci = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      const nightly = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/nightly.yml", name: "Nightly" },
        AT,
      );
      // Registering again keeps the id and follows the file's name.
      expect(
        CiRunsSql.registerWorkflow(
          sql,
          1,
          { path: ".githost/workflows/ci.yml", name: "CI" },
          AT + 1,
        ).workflowId,
      ).toBe(ci.workflowId);
      const a = CiRunsSql.insertRun(sql, 1, run(ci.workflowId), AT);
      CiRunsSql.insertRun(
        sql,
        1,
        run(ci.workflowId, {
          event: "pull_request",
          headBranch: "wrap",
          pulls: [2],
        }),
        AT,
      );
      CiRunsSql.insertRun(
        sql,
        1,
        run(nightly.workflowId, { event: "schedule" }),
        AT,
      );
      finish(sql, a.runId, "success");
    });

    // The count is the repository's, whatever the page holds.
    const onePage = await get<Ci.WorkflowsPage>(stub, "/ci/workflows?limit=1");
    expect(onePage.body).toMatchObject({ total: 2, next: "1" });
    expect(onePage.body.items).toHaveLength(1);
    const wf = await get<Ci.WorkflowsPage>(stub, "/ci/workflows");
    expect(wf.body.total).toBe(2);
    expect(wf.body.items.map((w) => [w.workflowId, w.name])).toEqual([
      [1, "CI"],
      [2, "Nightly"],
    ]);
    expect((await get<Ci.WorkflowVal>(stub, "/ci/workflows/2")).body.path).toBe(
      ".githost/workflows/nightly.yml",
    );
    expect((await get(stub, "/ci/workflows/9")).status).toBe(404);

    // By its file's name, wherever it falls in the list.
    await runInDurableObject(stub, (_, state) => {
      for (let i = 0; i < 101; i++)
        CiRunsSql.registerWorkflow(
          state.storage.sql,
          1,
          {
            path: ".github/workflows/w" + String(i) + ".yml",
            name: "W" + String(i),
          },
          AT,
        );
    });
    const last = await get<Ci.WorkflowVal>(
      stub,
      "/ci/workflows/files/w100.yml",
    );
    expect(last.body.name).toBe("W100");
    expect((await get(stub, "/ci/workflows/files/none.yml")).status).toBe(404);

    const all = await get<Repo.Page<Ci.RunVal>>(stub, "/ci/runs");
    expect(
      all.body.items.map((r) => [r.runId, r.workflowName, r.runNumber]),
    ).toEqual([
      [3, "Nightly", 1],
      [2, "CI", 2],
      [1, "CI", 1],
    ]);
    expect(all.body.next).toBeNull();
    const ids = async (q: string) =>
      (await get<Repo.Page<Ci.RunVal>>(stub, "/ci/runs" + q)).body.items.map(
        (r) => r.runId,
      );
    expect(await ids("?workflow=1")).toEqual([2, 1]);
    expect(await ids("?branch=wrap")).toEqual([2]);
    expect(await ids("?event=schedule")).toEqual([3]);
    expect(await ids("?status=success")).toEqual([1]);
    expect(await ids("?status=queued")).toEqual([3, 2]);
    expect(await ids("?head=" + HEAD + "&event=push")).toEqual([1]);
    expect(await ids("?workflow=1&branch=main&status=completed")).toEqual([1]);

    const first = await get<Repo.Page<Ci.RunVal>>(stub, "/ci/runs?limit=2");
    expect(first.body.items.map((r) => r.runId)).toEqual([3, 2]);
    expect(first.body.next).toBe("2");
    expect(await ids("?limit=2&cursor=" + String(first.body.next))).toEqual([
      1,
    ]);

    const wfRuns = await get<Repo.Page<Ci.RunVal>>(
      stub,
      "/ci/workflows/1/runs",
    );
    expect(wfRuns.body.items.map((r) => r.runId)).toEqual([2, 1]);
    expect((await get(stub, "/ci/workflows/999/runs")).status).toBe(404);

    const one = await get<Ci.RunVal>(stub, "/ci/runs/2");
    expect(one.body).toMatchObject({
      runId: 2,
      workflowPath: ".githost/workflows/ci.yml",
      event: "pull_request",
      headBranch: "wrap",
      pulls: [2],
      attempt: 1,
      cancelRequested: false,
      approved: null,
      noSecrets: null,
      actor: person,
    });
    expect((await get(stub, "/ci/runs/9")).status).toBe(404);
    expect((await get(stub, "/ci/runs?status=bogus")).status).toBe(400);
    expect((await get(stub, "/ci/runs?head=abc")).status).toBe(422);
  });

  it("finds the runs made in a time, however many are newer, and the one a check suite is of", async () => {
    const stub = await fresh("ci-runs-created");
    const HOUR = 3_600_000;
    await seed(stub, (sql) => {
      const { workflowId } = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      // More than a page looks through after the ones asked for; run 3 is gone, as a deleted one is.
      for (let i = 0; i < CiRunsSql.RUN_WINDOW + 20; i++)
        CiRunsSql.insertRun(
          sql,
          1,
          run(workflowId, { event: i % 2 === 0 ? "push" : "schedule" }),
          AT + i * HOUR,
        );
      sql.exec("DELETE FROM ci_runs WHERE run_id = 3");
    });
    const asked = async (q: string): Promise<Ci.RunsPage> =>
      (await get<Ci.RunsPage>(stub, "/ci/runs" + q)).body;
    const ids = async (q: string): Promise<number[]> =>
      (await asked(q)).items.map((r) => r.runId);
    const at = (i: number): string => String(AT + i * HOUR);

    const both = "?createdFrom=" + at(1) + "&createdTo=" + at(4);
    expect(await asked(both)).toMatchObject({ next: null, total: null });
    expect(await ids(both)).toEqual([5, 4, 2]);
    expect(await ids(both + "&event=schedule")).toEqual([4, 2]);
    expect(await ids("?createdTo=" + at(1))).toEqual([2, 1]);
    expect(await ids("?createdTo=" + String(AT - 1))).toEqual([]);
    expect(await ids("?createdFrom=" + at(5000))).toEqual([]);
    const last = CiRunsSql.RUN_WINDOW + 20;
    expect(await ids("?createdFrom=" + at(last - 2))).toEqual([last, last - 1]);
    // A page's cursor goes on inside the time, and stops at its start.
    const first = await asked(both + "&limit=2");
    expect(first.items.map((r) => r.runId)).toEqual([5, 4]);
    expect(await ids(both + "&cursor=" + String(first.next))).toEqual([2]);

    const [five] = (await asked(both)).items;
    const suite = "?suite=" + String(five?.suiteId);
    expect(await ids(suite)).toEqual([5]);
    expect(await ids(suite + "&event=schedule")).toEqual([]);
    expect(await ids("?suite=999999")).toEqual([]);
  });

  it("filters by actor, and answers totals kept as runs are made and settle (none past one filter)", async () => {
    const stub = await fresh("ci-runs-totals");
    const agent: Repo.Actor = { accountId: 2_000_001, ownerId: 11 };
    await seed(stub, (sql) => {
      const ci = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      const a = CiRunsSql.insertRun(sql, 1, run(ci.workflowId), AT);
      CiRunsSql.insertRun(
        sql,
        1,
        run(ci.workflowId, { actor: agent, headBranch: "wrap" }),
        AT,
      );
      CiRunsSql.insertRun(sql, 1, run(ci.workflowId, { actor: agent }), AT);
      // Settled through the writer the runner's reports use, then re-run: the triggers follow
      // status and conclusion both ways.
      CiRunsSql.updateRunState(
        sql,
        a.runId,
        { status: "completed", conclusion: "failure" },
        AT + 1,
      );
    });
    type Page = { items: { runId: number }[]; total: number | null };
    const page = async (q: string) =>
      (await get<Page>(stub, "/ci/runs" + q)).body;
    const ids = async (q: string) => (await page(q)).items.map((r) => r.runId);
    expect(await ids("?actor=2000001")).toEqual([3, 2]);
    expect(await ids("?actor=11")).toEqual([1]);
    expect(await ids("?actor=99")).toEqual([]);
    expect((await page("")).total).toBe(3);
    expect((await page("?actor=2000001")).total).toBe(2);
    expect((await page("?actor=99")).total).toBe(0);
    expect((await page("?workflow=1")).total).toBe(3);
    expect((await page("?branch=wrap")).total).toBe(1);
    expect((await page("?status=queued")).total).toBe(2);
    expect((await page("?status=failure")).total).toBe(1);
    expect((await page("?limit=1")).total).toBe(3);
    // Two filters: no total is kept for the pair.
    expect((await page("?actor=2000001&branch=wrap")).total).toBeNull();
    expect(await ids("?actor=2000001&branch=wrap")).toEqual([2]);

    await seed(stub, (sql) => {
      CiRunsSql.startAttempt(
        sql,
        1,
        2,
        { by: person, act: Acts.NOBODY, noSecrets: null },
        AT + 2,
      );
    });
    expect((await page("?status=queued")).total).toBe(3);
    expect((await page("?status=failure")).total).toBe(0);
    expect((await page("?status=completed")).total).toBe(0);
    expect((await page("")).total).toBe(3);
  });

  it("is whoever asked for it again's, when a hook began it; a stranger's code stays a stranger's", async () => {
    const stub = await fresh("ci-runs-foreign");
    const got = await seed(stub, (sql) => {
      const { workflowId } = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      return (["mod", "stranger", "writer"] as const).map((standing) => {
        const { act } = byOf(sql, standing);
        const { runId } = CiRunsSql.insertRun(
          sql,
          1,
          run(workflowId, { act }),
          AT,
        );
        const again = ActsSql.put(sql, actBy(person, { cause: act }));
        CiRunsSql.startAttempt(
          sql,
          runId,
          2,
          { by: person, act: again, noSecrets: null },
          AT + 1,
        );
        return EventsSql.standingOf(sql, CiRunsSql.selectBy(sql, 1, runId));
      });
    });
    expect(got).toEqual(["writer", "stranger", "writer"]);
  });

  it("a page filtered by two keys walks at most RUN_WINDOW runs, coming back short with a next", async () => {
    const stub = await fresh("ci-runs-window");
    await seed(stub, (sql) => {
      const { workflowId } = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      // The one match is the oldest; RUN_WINDOW + 5 newer runs on main don't match.
      CiRunsSql.insertRun(sql, 1, run(workflowId, { event: "schedule" }), AT);
      for (let i = 0; i < CiRunsSql.RUN_WINDOW + 5; i++)
        CiRunsSql.insertRun(sql, 1, run(workflowId), AT);
    });
    const first = await get<Repo.Page<Ci.RunVal>>(
      stub,
      "/ci/runs?branch=main&event=schedule",
    );
    expect(first.body.items).toEqual([]);
    // The window was the newest RUN_WINDOW runs: the next page starts below the last one walked.
    // Runs 1006 down to 7: the next page starts below run 7.
    expect(first.body.next).toBe("7");
    const second = await get<Repo.Page<Ci.RunVal>>(
      stub,
      "/ci/runs?branch=main&event=schedule&cursor=" + String(first.body.next),
    );
    expect(second.body.items.map((r) => r.runId)).toEqual([1]);
    expect(second.body.next).toBeNull();
    // A numbered page counts through the same window, which ended first: refused, not empty.
    const counted = await get(
      stub,
      "/ci/runs?branch=main&event=schedule&skip=30",
    );
    expect(counted.status).toBe(422);
    // One filter counts in its index, so it has no window.
    const deep = await get<Repo.Page<Ci.RunVal>>(
      stub,
      "/ci/runs?branch=main&limit=10&skip=1000",
    );
    expect(deep.body.items.map((r) => r.runId)).toEqual([6, 5, 4, 3, 2, 1]);
    expect(deep.body.next).toBeNull();
  });

  it("says a head's checks in a word as the roll-up does, in a few rows however many reported", async () => {
    const stub = await fresh("ci-head-state");
    const heads = ["1", "2", "3", "4", "5"].map((c) => c.repeat(40));
    const [, passed = "", running = "", failed = "", byStatus = ""] = heads;
    await seed(stub, (sql) => {
      const check = (
        headOid: string,
        name: string,
        conclusion: "success" | "failure" | null,
      ) =>
        CiSql.insertCheck(
          sql,
          1,
          {
            kind: "check",
            headOid,
            headBranch: "main",
            name,
            creator: person,
            status: conclusion === null ? "in_progress" : "completed",
            conclusion,
            detailsUrl: null,
            externalId: null,
            startedAt: null,
            completedAt: null,
            output: null,
          },
          AT,
        );
      for (let i = 0; i < 60; i++)
        for (const head of [passed, running, failed])
          check(head, "check " + String(i), "success");
      check(running, "last", null);
      check(failed, "slow", null);
      check(failed, "last", "failure");
      CiSql.insertStatus(
        sql,
        1,
        {
          oid: byStatus,
          context: "ci",
          state: "pending",
          description: null,
          targetUrl: null,
          creator: person,
        },
        AT,
      );
    });
    const read = await seed(stub, (sql) =>
      heads.map((oid) => ({
        state: CiSql.headState(sql, oid),
        rolled: CiSql.commitStates(sql, [oid])[0]?.state,
      })),
    );
    // The five heads together, the one with 61 checks among them.
    const rows = await rowsOf(stub, () =>
      seed(stub, (sql) => heads.map((oid) => CiSql.headState(sql, oid))),
    );
    expect(read.map((r) => r.state)).toEqual([
      null,
      "success",
      "pending",
      "failure",
      "pending",
    ]);
    expect(read.map((r) => r.rolled)).toEqual(read.map((r) => r.state));
    expect(rows.read).toBeLessThanOrEqual(5 * 6);
  });

  it("reads a run of 256 jobs once, and the page's own jobs, whichever page is asked", async () => {
    const stub = await fresh("ci-runs-jobs-rows");
    await seed(stub, (sql) => {
      const { workflowId } = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      const r = CiRunsSql.insertRun(sql, 1, run(workflowId), AT);
      for (let i = 1; i <= 256; i++)
        CiSql.insertCheck(
          sql,
          1,
          {
            kind: "job",
            headOid: HEAD,
            headBranch: "main",
            name: "job " + String(i),
            creator: person,
            status: i > 200 ? "queued" : "completed",
            conclusion: i > 200 ? null : i > 170 ? "failure" : "success",
            detailsUrl: null,
            externalId: null,
            startedAt: null,
            completedAt: null,
            output: null,
            job: {
              runId: r.runId,
              suiteId: r.suiteId,
              attempt: 1,
              key: "job" + String(i),
              needs: [],
            },
          },
          AT,
        );
    });
    const read = (
      skip: number,
    ): Promise<{ ids: number[]; failing: number; rows: number }> =>
      seed(stub, (sql) => {
        const cursors: { rowsRead: number }[] = [];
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
        const page = CiRunsSql.selectJobsPage(counted, 1, 1, 1, {
          after: 0,
          skip,
          limit: 100,
        });
        expect(page.total).toBe(256);
        expect(page.states).toEqual({
          failed: 30,
          canceled: 0,
          running: 0,
          waiting: 56,
        });
        return {
          ids: page.items.map((j) => j.checkId),
          failing: page.failing.length,
          rows: cursors.reduce((n, c) => n + c.rowsRead, 0),
        };
      });
    const pages = [await read(0), await read(100), await read(200)];
    expect(pages.map((p) => [p.ids[0], p.ids.at(-1), p.failing])).toEqual([
      [1, 100, 20],
      [101, 200, 20],
      [201, 256, 20],
    ]);
    // The attempt's 256 once, then three for each job shown, and the run, its workflow and the settings.
    for (const p of pages) expect(p.rows).toBeLessThanOrEqual(560);
  });

  it("lists a run's jobs by attempt; a job carries its workflow and event; a check run isn't a job", async () => {
    const stub = await fresh("ci-runs-jobs");
    await seed(stub, (sql) => {
      const { workflowId } = CiRunsSql.registerWorkflow(
        sql,
        1,
        { path: ".githost/workflows/ci.yml", name: "CI" },
        AT,
      );
      const r = CiRunsSql.insertRun(sql, 1, run(workflowId), AT);
      for (const [key, needs] of [
        ["build", []],
        ["test", ["build"]],
      ] as const)
        CiSql.insertCheck(
          sql,
          1,
          {
            kind: "job",
            headOid: HEAD,
            headBranch: "main",
            name: key,
            creator: person,
            status: "queued",
            conclusion: null,
            detailsUrl: null,
            externalId: null,
            startedAt: null,
            completedAt: null,
            output: null,
            job: { runId: r.runId, suiteId: r.suiteId, attempt: 1, key, needs },
          },
          AT,
        );
      CiSql.insertCheck(
        sql,
        1,
        {
          kind: "check",
          headOid: HEAD,
          headBranch: null,
          name: "lint",
          creator: person,
          status: "queued",
          conclusion: null,
          detailsUrl: null,
          externalId: null,
          startedAt: null,
          completedAt: null,
          output: null,
        },
        AT,
      );
    });
    const jobs = await get<Ci.JobsPage>(stub, "/ci/runs/1/jobs");
    // Two jobs; the check run on the same head isn't one.
    expect(jobs.body.total).toBe(2);
    expect(
      jobs.body.items.map((j) => [
        j.checkId,
        j.key,
        j.needs,
        j.workflowName,
        j.runEvent,
        j.attempt,
      ]),
    ).toEqual([
      [1, "build", [], "CI", "push", 1],
      [2, "test", ["build"], "CI", "push", 1],
    ]);
    const paged = await get<Repo.Page<Ci.CheckVal>>(
      stub,
      "/ci/runs/1/attempts/1/jobs?limit=1&cursor=1",
    );
    expect(paged.body.items.map((j) => j.checkId)).toEqual([2]);
    expect((paged.body as Ci.JobsPage).total).toBe(2);
    expect(jobs.body.states).toEqual({
      failed: 0,
      canceled: 0,
      running: 0,
      waiting: 2,
    });
    // A failure on a page that isn't shown is still told of.
    await seed(stub, (sql) =>
      sql.exec(
        "UPDATE ci_checks SET status = 'completed', conclusion = 'failure' WHERE check_id = 2",
      ),
    );
    const other = await get<Ci.JobsPage>(stub, "/ci/runs/1/jobs?limit=1");
    expect(other.body.items.map((j) => j.checkId)).toEqual([1]);
    expect(other.body.states).toMatchObject({ failed: 1, waiting: 1 });
    expect(other.body.failing).toEqual([{ checkId: 2, name: "test" }]);
    await seed(stub, (sql) =>
      sql.exec(
        "UPDATE ci_checks SET status = 'queued', conclusion = NULL WHERE check_id = 2",
      ),
    );
    expect((await get(stub, "/ci/runs/1/attempts/2/jobs")).status).toBe(404);
    expect((await get(stub, "/ci/runs/9/jobs")).status).toBe(404);
    expect((await get<Ci.CheckVal>(stub, "/ci/jobs/2")).body).toMatchObject({
      kind: "job",
      runId: 1,
      suiteId: 1,
      name: "test",
    });
    // The app's check run: a check, not a job.
    expect((await get(stub, "/ci/jobs/3")).status).toBe(404);
    expect(
      (await get<Ci.CheckVal>(stub, "/ci/checks/3")).body.workflowName,
    ).toBe(null);
  });
});

describe("the artifacts list", () => {
  /** Three runs, and `n` artifacts among them: by turns log (ready), dist (expired), log (deleted) and dist (failed). */
  const many = (sql: SqlStorage, n: number): void => {
    const { workflowId } = CiRunsSql.registerWorkflow(
      sql,
      1,
      { path: ".githost/workflows/ci.yml", name: "CI" },
      AT,
    );
    for (let i = 0; i < 3; i++)
      CiRunsSql.insertRun(sql, 1, run(workflowId), AT);
    const states = ["ready", "expired", "deleted", "failed"] as const;
    for (let i = 0; i < n; i++) {
      const id = ArtifactsSql.insertArtifact(sql, {
        repoId: 1,
        runId: (i % 3) + 1,
        attempt: 1,
        jobId: 1,
        name: i % 2 === 0 ? "log" : "dist",
        bytes: 1,
        digest: null,
        overwrite: false,
        reservationId: null,
        now: AT,
        expiresAt: AT + 1,
      });
      ArtifactsSql.setState(sql, id, states[i % 4] ?? "ready", AT);
    }
  };
  const all = { runId: undefined, name: undefined };

  it("pages the ready and expired, newest first, with the total of each filter", async () => {
    const stub = await fresh("ci-artifacts-page");
    const out = await seed(stub, (sql) => {
      many(sql, 1200);
      return [all, { ...all, name: "log" }, { ...all, runId: 2 }].map((f) => {
        const { total, rows } = ArtifactsSql.selectListed(
          sql,
          f,
          100,
          100,
          5000,
          undefined,
        );
        const first = ArtifactsSql.selectListed(
          sql,
          f,
          100,
          0,
          5000,
          undefined,
        ).rows;
        const ids = [...first, ...rows].map((r) => r.artifactId);
        return {
          total,
          shown: rows.length,
          heads: rows.every((r) => r.headOid === HEAD),
          ordered: ids.every((id, i) => i === 0 || id < (ids[i - 1] ?? 0)),
        };
      });
    });
    expect(out).toEqual([
      { total: 600, shown: 100, heads: true, ordered: true },
      { total: 300, shown: 100, heads: true, ordered: true },
      { total: 200, shown: 100, heads: true, ordered: true },
    ]);
  });

  it("stops after a fixed number looked at, whatever matches", async () => {
    const stub = await fresh("ci-artifacts-window");
    const out = await seed(stub, (sql) => {
      many(sql, 400);
      // The newest 40 are all deleted: passed over, they still count as looked at.
      sql.exec(
        "UPDATE ci_artifacts SET state = 'deleted' WHERE artifact_id > 360",
      );
      return [all, { ...all, name: "none" }].map((f) => {
        const { total, rows, looked } = ArtifactsSql.selectListed(
          sql,
          f,
          30,
          0,
          80,
          undefined,
        );
        return { total, shown: rows.length, looked };
      });
    });
    expect(out).toEqual([
      { total: 20, shown: 20, looked: 80 },
      { total: 0, shown: 0, looked: 80 },
    ]);
  });

  it("reads an ordinary repository's page in a row for each artifact and four for each shown", async () => {
    const stub = await fresh("ci-artifacts-rows");
    await seed(stub, (sql) => {
      many(sql, 200);
    });
    const { read, written } = await rowsOf(stub, () =>
      get(stub, "/ci/artifacts?per_page=30"),
    );
    expect(written).toBe(0);
    expect(read).toBeLessThanOrEqual(200 + 30 * 4 + 10);
  });
  it("goes on past the window by cursor, each listed artifact once and in order", async () => {
    const stub = await fresh("ci-artifacts-cursor");
    const out = await seed(stub, (sql) => {
      many(sql, 400);
      return [all, { ...all, name: "log" }, { ...all, runId: 2 }].map((f) => {
        // A window of 80 numbers the first pages; the cursor walks the rest.
        const ids: number[] = [];
        let page = ArtifactsSql.selectListed(sql, f, 30, 0, 80, undefined);
        let pages = 1;
        ids.push(...page.rows.map((r) => r.artifactId));
        while (page.next !== null) {
          page = ArtifactsSql.selectListed(sql, f, 30, 0, 80, page.next);
          pages++;
          ids.push(...page.rows.map((r) => r.artifactId));
        }
        const listed = sql
          .exec<{ id: number }>(
            "SELECT artifact_id AS id FROM ci_artifacts WHERE state IN ('ready', 'expired') " +
              "AND (?1 IS NULL OR name = ?1) AND (?2 IS NULL OR run_id = ?2) ORDER BY artifact_id DESC",
            f.name ?? null,
            f.runId ?? null,
          )
          .toArray()
          .map((r) => r.id);
        return {
          same: JSON.stringify(ids) === JSON.stringify(listed),
          n: ids.length,
          pages,
        };
      });
    });
    expect(out).toEqual([
      { same: true, n: 200, pages: 7 },
      { same: true, n: 100, pages: 4 },
      { same: true, n: 67, pages: 3 },
    ]);
  });

  type Listed = {
    readonly total: number;
    readonly artifacts: readonly Ci.ArtifactVal[];
    readonly next: Ci.ArtifactsAfter | null;
  };

  /** `n` artifacts of one run at once, every other one ready: as many as a long-lived repository keeps. */
  const bulk = (sql: SqlStorage, n: number): void => {
    many(sql, 0);
    sql.exec(
      "WITH RECURSIVE i(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM i WHERE k < ?) " +
        "INSERT INTO ci_artifacts (repo_id, run_id, attempt, job_id, name, bytes, state, created_at, updated_at, expires_at) " +
        "SELECT 1, 1, 1, 1, 'a' || k, 1, CASE k % 2 WHEN 0 THEN 'ready' ELSE 'deleted' END, ?, ?, ? FROM i",
      n,
      AT,
      AT,
      AT + 1,
    );
  };

  it("reads a page by cursor in one walk, with the first page's total, however many are kept", async () => {
    const read: number[] = [];
    for (const n of [11_000, 22_000]) {
      const stub = await fresh("ci-artifacts-deep-" + String(n));
      await seed(stub, (sql) => bulk(sql, n));
      // Page 167 ends the newest 10,000 (half of them listed); its next goes on below them.
      const last = await get<Listed>(
        stub,
        "/ci/artifacts?per_page=30&page=167",
      );
      expect(last.body.artifacts).toHaveLength(20);
      const next = last.body.next;
      expect(next?.total).toBe(5000);
      expect(next?.before).toBeGreaterThan(0);
      const rows = await rowsOf(stub, async () => {
        const got = await get<Listed>(
          stub,
          "/ci/artifacts?per_page=30&cursor=" +
            String(next?.before) +
            "&total=" +
            String(next?.total),
        );
        expect(got.body.total).toBe(5000);
        expect(got.body.artifacts).toHaveLength(30);
        expect(got.body.next?.total).toBe(5000);
      });
      expect(rows.written).toBe(0);
      read.push(rows.read);
      // A cursor is both or neither.
      expect((await get(stub, "/ci/artifacts?cursor=5")).status).toBe(400);
    }
    expect(read[1]).toBe(read[0]);
    expect(read[0]).toBeLessThanOrEqual(1000 + 30 * 4 + 10);
  }, 120_000);
});
