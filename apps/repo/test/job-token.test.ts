// A running CI job's token (GITHUB_TOKEN) at its repository: what it writes within its workflow's
// `permissions`, as github-actions[bot] (JOB_ID, no account); what it can't, whatever they say; that
// it starts no run and has no inbox; that it ends with its job; and its requests' charge.
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actBy, actOf, byOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type {
  DurableObjectState,
  DurableObjectStub,
  SqlStorage,
} from "@cloudflare/workers-types";
import { JOB_ID } from "@githost/directory/read";
import type { JobPerms } from "@githost/lib/claims";
import type { State as RateState } from "@githost/lib/ratelimit";
import { describe, expect, it } from "vitest";
import { JOB_LIMITS } from "../src/ci/ci-job-rate-ops.ts";
import { READ_ACTIONS, STREAM_ACTIONS } from "../src/code/code.ts";
import { CI_ROUTES } from "../src/ci/ci-routes.ts";
import { OBJECT_ROUTES } from "../src/routes.ts";
import { rowsOf } from "./rows-of.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as PushHooksOps from "../src/pushhooks/pushhooks-ops.ts";
import * as PushHooksSql from "../src/pushhooks/pushhooks-sql.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";

const HEAD = "a".repeat(40);
const AT = 1_765_000_000_000;
const OWNER = 11;

interface World {
  readonly stub: DurableObjectStub<RepoDomain>;
  readonly repoId: number;
  readonly run: number;
  readonly job: number;
}

const inSql = <T>(w: World, fn: (sql: SqlStorage) => T): Promise<T> =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.transactionSync(() => fn(state.storage.sql)),
  );

let made = 0;

/**
 * A private repository with one run and its one running job. `rerunBy`: someone other than the
 * owner, whose push the run is for, ran it again.
 */
async function world(rerunBy?: number): Promise<World> {
  const repoId = 7_000 + made++;
  const stub = env.RepoDomain.getByName(
    "r" + String(repoId),
  ) as DurableObjectStub<RepoDomain>;
  const construct = await testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "service", purpose: "construct", anonymous: true },
  });
  const created = await stub.fetch("https://repo/", {
    method: "POST",
    headers: { authorization: "Bearer " + construct },
    body: JSON.stringify({
      repoId,
      ownerId: OWNER,
      tenantId: OWNER,
      name: "job-" + String(repoId),
      visibility: "private",
    }),
  });
  expect(created.status).toBe(201);
  const person = { accountId: OWNER, ownerId: null };
  const ids = await runInDurableObject(
    stub,
    (_i: RepoDomain, state: DurableObjectState) =>
      state.storage.transactionSync(() => {
        const { sql } = state.storage;
        const ci = CiRunsSql.registerWorkflow(
          sql,
          repoId,
          { path: ".githost/workflows/ci.yml", name: "CI" },
          AT,
        );
        const run = CiRunsSql.insertRun(
          sql,
          repoId,
          {
            workflowId: ci.workflowId,
            title: null,
            event: "push",
            headOid: HEAD,
            headBranch: "main",
            actor: person,
            triggeringActor:
              rerunBy === undefined
                ? person
                : { accountId: rerunBy, ownerId: null },
            act:
              rerunBy === undefined
                ? ActsSql.put(sql, actBy(person))
                : ActsSql.put(
                    sql,
                    actOf(rerunBy, null, {
                      cause: ActsSql.put(sql, actBy(person)),
                    }),
                  ),
            status: "in_progress",
            noSecrets: null,
            pulls: [],
          },
          AT,
        );
        const job = CiSql.insertCheck(
          sql,
          repoId,
          {
            kind: "job",
            headOid: HEAD,
            headBranch: "main",
            name: "build",
            creator: person,
            status: "in_progress",
            conclusion: null,
            detailsUrl: null,
            externalId: null,
            startedAt: AT,
            completedAt: null,
            output: null,
            job: {
              runId: run.runId,
              suiteId: run.suiteId,
              attempt: 1,
              key: "build",
              needs: [],
            },
          },
          AT,
        );
        sql.exec(
          "INSERT INTO refs (name, oid) VALUES ('refs/heads/main', ?)",
          HEAD,
        );
        return { run: run.runId, job: job.checkId };
      }),
  );
  return { stub, repoId, ...ids };
}

const token = (
  w: World,
  perms: JobPerms,
  over: { repoId?: number; attempt?: number } = {},
): Promise<string> =>
  testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    aud: ["api", "repo"],
    sub: {
      kind: "job",
      repoId: over.repoId ?? w.repoId,
      run: w.run,
      job: w.job,
      attempt: over.attempt ?? 1,
      perms,
    },
  });

async function ask<T = Record<string, unknown>>(
  w: World,
  seal: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ readonly status: number; readonly body: T }> {
  const r = await w.stub.fetch("https://repo" + path, {
    method,
    headers: { authorization: "Bearer " + seal },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await r.text();
  return {
    status: r.status,
    body: (text === "" ? null : JSON.parse(text)) as T,
  };
}

const endJob = (w: World) =>
  inSql(
    w,
    (sql) =>
      sql.exec(
        "UPDATE ci_checks SET status = 'completed', conclusion = 'success' WHERE check_id = ?",
        w.job,
      ).rowsWritten,
  );

const WRITES: JobPerms = {
  contents: "write",
  issues: "write",
  pull_requests: "write",
  checks: "write",
  actions: "write",
};

const charge = (w: World, seal: string, over: object = {}, late = false) =>
  ask<RateState>(w, seal, "POST", "/ci/job/rate", {
    meter: {
      resource: "core",
      cost: 1,
      write: false,
      conditional: false,
      ...over,
    },
    late,
  });

describe("what a job's token writes", () => {
  it("opens, comments on and labels an issue as github-actions[bot], telling its inbox nothing", async () => {
    const w = await world();
    const seal = await token(w, { issues: "write" });
    const issue = await ask(w, seal, "POST", "/issues", { title: "Flaky" });
    expect(issue.status, JSON.stringify(issue.body)).toBe(201);
    expect(issue.body).toMatchObject({
      author: { accountId: JOB_ID, ownerId: null },
    });
    const comment = await ask<{ commentId: number }>(
      w,
      seal,
      "POST",
      "/issues/1/comments",
      { body: "Failed on main" },
    );
    expect(comment.status, JSON.stringify(comment.body)).toBe(201);
    expect(comment.body).toMatchObject({ author: { accountId: JOB_ID } });
    const edited = await ask(
      w,
      seal,
      "PATCH",
      "/issues/comments/" + String(comment.body.commentId),
      { body: "Fixed" },
    );
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    const inboxes = await runInDurableObject(w.stub, (d: RepoDomain) => {
      const context = d.initContext(reads(env.directory));
      return context === undefined
        ? []
        : [...new Set(ReplicationOps.pending(context).map((r) => r.dest))];
    });
    expect(
      inboxes.filter((d) => d.includes("inbox") && d.includes("-")),
    ).toEqual([]);
  });

  it("posts once for a key it sends again, and another job's same key is its own (githost#787)", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    await ask(w, seal, "POST", "/issues", { title: "Flaky" });
    const say = async (job: number) => {
      const said = await ask<{ commentId: number }>(
        w,
        await token({ ...w, job }, WRITES),
        "POST",
        "/issues/1/comments",
        { body: "Failed on main", sentId: "nightly" },
      );
      expect(said.status, JSON.stringify(said.body)).toBe(201);
      return said.body.commentId;
    };
    const first = await say(w.job);
    expect(await say(w.job)).toBe(first);
    // The same workflow's next job, with the key its file names.
    const next = await inSql(w, (sql) => {
      const columns = sql
        .exec<{ name: string }>(
          "SELECT name FROM pragma_table_info('ci_checks') WHERE name <> 'check_id'",
        )
        .toArray()
        .map((c) => c.name)
        .join(", ");
      return sql
        .exec<{ id: number }>(
          `INSERT INTO ci_checks (${columns}) SELECT ${columns} FROM ci_checks WHERE check_id = ? RETURNING check_id AS id`,
          w.job,
        )
        .one().id;
    });
    expect(await say(next)).not.toBe(first);
    // Nor may a job settle one: every job's token has the permission it asks.
    const settled = await ask(w, seal, "POST", "/sends/nightly/settle");
    expect(settled.status).toBe(403);
  });

  it("makes a release, a check run and a status", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    const check = await ask(w, seal, "POST", "/ci/checks", {
      name: "lint",
      headOid: HEAD,
      status: "completed",
      conclusion: "success",
    });
    expect(check.status, JSON.stringify(check.body)).toBe(201);
    expect(check.body).toMatchObject({ creator: { accountId: JOB_ID } });
    const status = await ask(w, seal, "POST", "/ci/statuses/" + HEAD, {
      state: "success",
      context: "deploy",
    });
    expect(status.status, JSON.stringify(status.body)).toBe(201);
    const release = await ask(w, seal, "POST", "/releases", {
      tag: "v1",
      draft: true,
    });
    expect(release.status, JSON.stringify(release.body)).toBe(201);
    expect(release.body).toMatchObject({ author: { accountId: JOB_ID } });
  });

  it("sets off no register.ts hook, not even one for anyone's act", async () => {
    const w = await world();
    const heard = (): Promise<string[]> =>
      inSql(w, (sql) =>
        sql
          .exec<{ event: string }>(
            "SELECT payload ->> '$.event' AS event FROM actor_queue WHERE type = 'pushhooks/event'",
          )
          .toArray()
          .map((r) => r.event),
      );
    await inSql(w, (sql) => {
      PushHooksSql.writeMods(
        sql,
        {
          ref: "refs/heads/main",
          mods: [
            {
              file: "triage.ts",
              bundle: "e".repeat(40),
              permissions: null,
              hooks: (
                ["issues", "issue_comment", "check_run", "status"] as const
              ).map((event) => ({
                name: "triage/hear_" + event,
                event,
                ref: null,
                paths: null,
                content: false,
                partial: false,
                work: false,
                catches: false,
                from: "anyone" as const,
              })),
              code: "export default 1;",
            },
          ],
        },
        {
          act: actOf(OWNER, null, { login: "octo" }),
          ref: "refs/heads/main",
          old: "0".repeat(40),
          new: "a".repeat(40),
          pull: null,
        },
        AT,
      );
    });
    const seal = await token(w, WRITES);
    for (const [path, body] of [
      ["/issues", { title: "Flaky" }],
      ["/issues/1/comments", { body: "Failed on main" }],
      [
        "/ci/checks",
        {
          name: "lint",
          headOid: HEAD,
          status: "completed",
          conclusion: "success",
        },
      ],
      ["/ci/statuses/" + HEAD, { state: "success", context: "deploy" }],
    ] as const)
      expect([path, (await ask(w, seal, "POST", path, body)).status]).toEqual([
        path,
        201,
      ]);
    expect(await heard()).toEqual([]);
    // The same hooks hear a person: one of the job's own events, as if they had done it.
    await inSql(w, (sql) => {
      PushHooksOps.recorded(
        { sql },
        1,
        {
          type: "issues.opened",
          actor: { accountId: OWNER, ownerId: null },
          subject: { kind: "issue", id: "1" },
          payload: {},
        },
        byOf(sql, "stranger"),
        AT,
      );
    });
    expect(await heard()).toEqual(["issues"]);
  });

  it("writes nothing its permissions leave out, and starts no run", async () => {
    const w = await world();
    const reads = await token(w, { contents: "read", issues: "read" });
    expect((await ask(w, reads, "GET", "/issues")).status).toBe(200);
    expect(
      (await ask(w, reads, "POST", "/issues", { title: "x" })).status,
    ).toBe(403);
    expect(
      (await ask(w, reads, "POST", "/releases", { tag: "v1" })).status,
    ).toBe(403);
    const writes = await token(w, WRITES);
    await ask(w, writes, "POST", "/issues", { title: "Opened by a job" });
    expect(
      await inSql(
        w,
        (sql) =>
          sql
            .exec<{ n: number }>("SELECT COUNT(*) AS n FROM ci_dispatches")
            .one().n,
      ),
    ).toBe(0);
  });

  it("never writes variables, secrets or settings, with actions: write or not", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    for (const [method, path, body] of [
      ["PUT", "/ci/retention", { days: 3 }],
      ["PUT", "/ci/caches/policy", {}],
      ["POST", "/ci/variables", { name: "A", value: "b" }],
      ["PUT", "/ci/secrets/A", {}],
      ["DELETE", "/ci/secrets/A", undefined],
    ] as const)
      expect([path, (await ask(w, seal, method, path, body)).status]).toEqual([
        path,
        403,
      ]);
  });

  it("opens a pull request that keeps the people its run acts for", async () => {
    const RERUN_BY = 12;
    const w = await world(RERUN_BY);
    const seal = await token(w, WRITES);
    const pull = await ask(w, seal, "POST", "/pulls", {
      title: "Bump",
      head: { ref: "bump", oid: "b".repeat(40), repoId: w.repoId },
      base: { ref: "main", oid: HEAD, repoId: w.repoId },
    });
    expect(pull.status, JSON.stringify(pull.body)).toBe(201);
    const kept = await inSql(w, (sql) =>
      ["pulls", "pull_revisions"].map((table) =>
        sql
          .exec<{ act: number }>(`SELECT act FROM ${table}`)
          .toArray()
          .map((row) => {
            const act = ActsSql.select(sql, row.act);
            return {
              by: act.accountId,
              people: ActsSql.peopleOf(sql, act).toSorted((a, b) => a - b),
            };
          }),
      ),
    );
    const of = { by: JOB_ID, people: [OWNER, RERUN_BY] };
    expect(kept).toEqual([[of], [of]]);
  });

  it("comments on and labels a pull request with `issues: write` alone, as on GitHub (githost#1105)", async () => {
    const w = await world();
    const pull = {
      title: "Bump",
      head: { ref: "bump", oid: "b".repeat(40), repoId: w.repoId },
      base: { ref: "main", oid: HEAD, repoId: w.repoId },
    };
    expect(
      (await ask(w, await token(w, WRITES), "POST", "/pulls", pull)).status,
    ).toBe(201);
    const seal = await token(w, { issues: "write" });
    const made = await ask(w, seal, "POST", "/issues/1/comments", {
      body: "Size: 12 kB",
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const at = "/issues/comments/" + String(made.body.commentId);
    expect(
      (await ask(w, seal, "PATCH", at, { body: "Size: 13 kB" })).status,
    ).toBe(200);
    expect(
      (await ask(w, seal, "POST", "/issues/1/labels", { labels: ["size"] }))
        .status,
    ).toBe(200);
    expect((await ask(w, seal, "DELETE", at)).status).toBeLessThan(300);
    // The pull request itself stays with `pull-requests`.
    expect(
      (await ask(w, seal, "PATCH", "/issues/1", { state: "closed" })).status,
    ).toBe(403);
  });

  it("is told the line its workflow's permissions lack, as a workflow spells it", async () => {
    const w = await world();
    const seal = await token(w, { issues: "write" });
    const pull = {
      title: "Bump",
      head: { ref: "bump", oid: "b".repeat(40), repoId: w.repoId },
      base: { ref: "main", oid: HEAD, repoId: w.repoId },
    };
    expect(await ask(w, seal, "POST", "/pulls", pull)).toMatchObject({
      status: 403,
      body: {
        message:
          "this job's token lacks pull_requests:write (add `pull-requests: write` to its workflow's `permissions`)",
      },
    });
  });

  it("does nothing that takes an account: no reaction, no approval of a run", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    await ask(w, seal, "POST", "/issues", { title: "One" });
    for (const [method, path, body] of [
      ["POST", "/issues/1/reactions", { content: "+1" }],
      ["POST", "/ci/runs/" + String(w.run) + "/approve", undefined],
    ] as const) {
      const r = await ask(w, seal, method, path, body);
      expect([path, r.status, JSON.stringify(r.body)]).toEqual([
        path,
        403,
        expect.any(String),
      ]);
    }
  });
});

describe("when a job's token stops", () => {
  it("is nothing at another repository, for a replaced attempt, or once its job ends", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    expect((await charge(w, seal)).status).toBe(200);
    const other = await token(w, WRITES, { repoId: w.repoId + 500 });
    expect((await ask(w, other, "GET", "/issues")).status).toBe(404);
    expect((await charge(w, other)).status).toBe(401);
    expect(
      (await charge(w, await token(w, WRITES, { attempt: 2 }))).status,
    ).toBe(401);
    await endJob(w);
    expect((await charge(w, seal)).status).toBe(401);
    expect((await ask(w, seal, "POST", "/issues", { title: "x" })).status).toBe(
      404,
    );
  });
});

describe("a job's requests", () => {
  it("are charged 1,000 an hour, graphql apart, refused past it without counting", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    const first = await charge(w, seal);
    expect(first.body).toMatchObject({
      refused: null,
      core: { limit: 1000, used: 1, remaining: 999 },
      graphql: { limit: 1000, used: 0 },
    });
    expect(
      (await charge(w, seal, { resource: "graphql", cost: 1000 })).body,
    ).toMatchObject({ refused: null, graphql: { remaining: 0 } });
    expect((await charge(w, seal, { resource: "graphql" })).body).toMatchObject(
      {
        refused: "primary",
        graphql: { used: 1000 },
      },
    );
    // The free ask still answers; a conditional read doesn't; a late charge is never refused.
    expect((await charge(w, seal, { cost: 999 })).body.refused).toBe(null);
    expect((await charge(w, seal, { cost: 0 })).body.refused).toBe(null);
    expect(
      (await charge(w, seal, { cost: 0, conditional: true })).body.refused,
    ).toBe("primary");
    expect(
      (await charge(w, seal, { conditional: true }, true)).body,
    ).toMatchObject({ refused: null, core: { used: 1001, remaining: 0 } });
  });

  it("are held to a minute's writes, and begin afresh when the hour ends", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    for (let i = 0; i < JOB_LIMITS.writesPerMinute; i++)
      expect((await charge(w, seal, { write: true })).body.refused).toBe(null);
    const over = await charge(w, seal, { write: true });
    expect(over.body.refused).toBe("secondary");
    expect(over.body.retryAfter).toBeGreaterThan(0);
    expect((await charge(w, seal)).body.refused).toBe(null);
    await inSql(
      w,
      (sql) =>
        sql.exec("UPDATE ci_job_rates SET reset = 1, minute_reset = 1")
          .rowsWritten,
    );
    expect((await charge(w, seal, { write: true })).body).toMatchObject({
      refused: null,
      core: { used: 1 },
    });
  });

  it("read and write the same however many other jobs' hours have ended, and drop those a few at a time", async () => {
    const figures: { read: number; written: number }[] = [];
    for (const n of [50, 500]) {
      const w = await world();
      const seal = await token(w, WRITES);
      await inSql(
        w,
        (sql) =>
          sql.exec(
            "WITH RECURSIVE i(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM i WHERE k < ?) " +
              "INSERT INTO ci_job_rates (job_id, reset, core, graphql, writes, minute_reset, minute_writes) " +
              "SELECT 1000000 + k, 1, 1, 0, 0, 1, 0 FROM i",
            n,
          ).rowsWritten,
      );
      figures.push(await rowsOf(w.stub, () => charge(w, seal)));
      const left = await inSql(
        w,
        (sql) =>
          sql
            .exec<{ n: number }>(
              "SELECT COUNT(*) AS n FROM ci_job_rates WHERE job_id > 1000000",
            )
            .one().n,
      );
      expect(left).toBe(n - 4);
    }
    expect(figures[1]).toEqual(figures[0]);
    const rows = CI_ROUTES.find(
      (r) => r.method === "POST" && r.path === "/ci/job/rate",
    )?.rows;
    expect(figures[0]?.read).toBeLessThanOrEqual(rows?.read ?? 0);
    expect(figures[0]?.written).toBeLessThanOrEqual(rows?.written ?? 0);
  });

  it("refuses a meter it can't read", async () => {
    const w = await world();
    const seal = await token(w, WRITES);
    for (const over of [{ resource: "web" }, { cost: -1 }, { write: "yes" }])
      expect((await charge(w, seal, over)).status).toBe(400);
  });
});

/** A word only the private repository's own issue has. */
const PRIVATE = "marmalade";

/** What a job's token reads whatever its workflow says: metadata, which comes with the repository. */
const METADATA = ["GET /", "GET /subscribers"];

/** Purposes api signs only for a site administrator, whom it has checked (apps/api/src/admin). */
const ADMINS = [
  "admin",
  "acceptance",
  "check",
  "construct",
  "export",
  "kept-expire",
  "reclaim-due",
  "reclaim-state",
  "retell",
];

describe("what a job's token can't reach", () => {
  /** A private repository with an issue, and tokens that shouldn't read it, each with where to ask. */
  async function refusedTokens() {
    const w = await world();
    const elsewhere = await world();
    const ended = await world();
    for (const x of [w, ended]) {
      const made = await ask(x, await token(x, WRITES), "POST", "/issues", {
        title: PRIVATE,
        labels: [PRIVATE],
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
    }
    await endJob(ended);
    return [
      { why: "no permissions", at: w, bare: await token(w, {}) },
      {
        why: "another repository's",
        at: w,
        bare: await token(elsewhere, WRITES),
      },
      { why: "an ended job's", at: ended, bare: await token(ended, WRITES) },
      {
        why: "a replaced attempt's",
        at: w,
        bare: await token(w, WRITES, { attempt: 2 }),
      },
    ];
  }

  const claimOn = (
    iss: "api" | "git",
    purpose: string,
    on: string,
  ): Promise<string> =>
    testSeal({
      iss,
      key: iss === "api" ? TEST_KEYS.apiPrivate : TEST_KEYS.gitPrivate,
      aud: ["repo"],
      sub: { kind: "service", purpose, on },
    });

  it("is every route, with no permissions, for another repository, once its job ended, or its attempt was replaced", async () => {
    const callers = await refusedTokens();
    const wrong: string[] = [];
    let asked = 0;
    for (const r of OBJECT_ROUTES["RepoDomain"] ?? []) {
      const name = r.method + " " + r.path;
      // Recovering the object ends its session, whoever asks; only an administrator's claim does.
      if (r.path.startsWith("/pitr")) continue;
      const path = r.path.replace(/:[A-Za-z_]\w*(\([^)]*\))?/g, "1");
      const asks = callers.flatMap((c) => [
        { ...c, purpose: null },
        ...r.accepts.flatMap((a) =>
          a.kind === "service" &&
          a.iss.includes("api") &&
          !ADMINS.includes(a.purpose)
            ? [{ ...c, purpose: a.purpose }]
            : [],
        ),
      ]);
      asked += asks.length;
      await Promise.all(
        asks.map(async ({ why, at, bare, purpose }) => {
          const bearer =
            purpose === null ? bare : await claimOn("api", purpose, bare);
          const got = await at.stub.fetch("https://repo" + path, {
            method: r.method,
            headers: { authorization: "Bearer " + bearer },
            ...(r.method === "GET" ? {} : { body: "{}" }),
          });
          const text = await got.text();
          const open = why === "no permissions" && METADATA.includes(name);
          if ((got.status < 400 && !open) || text.includes(PRIVATE))
            wrong.push(`${why}: ${name}: ${String(got.status)}`);
        }),
      );
    }
    expect(wrong).toEqual([]);
    expect(asked).toBeGreaterThan(1000);
  }, 180_000);

  it("is its code, by a page's read or by git, said in a refusal", async () => {
    const callers = await refusedTokens();
    const repo = { owner: "octo", name: "demo" };
    const refs = {
      repo,
      protocol: 2,
      symrefs: true,
      peel: true,
      unborn: false,
    };
    const got: string[] = [];
    for (const { why, at, bare } of callers) {
      const code = await claimOn("api", "code", bare);
      const fetches = await claimOn("git", "fetch", bare);
      const pushes = await claimOn("git", "push", bare);
      const asks = [
        ...[...READ_ACTIONS, ...STREAM_ACTIONS].map(
          (action) => ["/code/" + action, code, { repo, params: {} }] as const,
        ),
        ["/git/refs", fetches, { ...refs, service: "upload-pack" }],
        ["/git/refs", pushes, { ...refs, service: "receive-pack" }],
        [
          "/git/fetch",
          fetches,
          {
            repo,
            protocol: 2,
            wants: [HEAD],
            haves: [],
            shallow: [],
            deepen: null,
            deepenSince: null,
            deepenNot: [],
            filter: null,
            done: true,
            caps: [],
          },
        ],
        [
          "/git/receive/start",
          pushes,
          {
            commands: [{ ref: "refs/heads/x", old: "0".repeat(40), new: HEAD }],
            atomic: false,
            declared: null,
            hooksOption: null,
          },
        ],
      ] as const;
      for (const [path, bearer, body] of asks) {
        const r = await ask<{ refused?: string }>(
          at,
          bearer,
          "POST",
          path,
          body,
        );
        if (r.body.refused === undefined)
          got.push(
            `${why}: ${path}: ${String(r.status)} ${JSON.stringify(r.body).slice(0, 200)}`,
          );
      }
    }
    expect(got).toEqual([]);
    // What refuses them is the token: one that may read isn't refused.
    const w = await world();
    const may = await claimOn(
      "git",
      "fetch",
      await token(w, { contents: "read" }),
    );
    const read = await ask<{ refused?: string }>(w, may, "POST", "/git/refs", {
      ...refs,
      service: "upload-pack",
    });
    expect([read.status, read.body.refused]).toEqual([200, undefined]);
  });
});
