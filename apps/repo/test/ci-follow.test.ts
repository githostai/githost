// `on: workflow_run` (githost#414): a run that moves starts the default branch's workflows that wait for it, and none
// of them, however many runs on, gets more than the run that started it (ci-follow-ops.ts).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { AGENT_IDS } from "@githost/directory/read";
import { reads } from "@githost/directory/d1";
import { describe, expect, it } from "vitest";
import starts from "../migrations/ci/0054-workflow-run-starts.sql";
import * as AuditActs from "../src/audit/audit-acts.ts";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import * as CiDefaultOps from "../src/ci/ci-default-ops.ts";
import * as CiDefaultSql from "../src/ci/ci-default-sql.ts";
import * as CiDispatchOps from "../src/ci/ci-dispatch-ops.ts";
import * as CiDispatchSql from "../src/ci/ci-dispatch-sql.ts";
import { MAX_DEPTH } from "../src/ci/ci-follow-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import * as CiTargetOps from "../src/ci/ci-target-ops.ts";
import * as DeploymentsSql from "../src/deployments/deployments-sql.ts";
import { cutOffAgent } from "../src/repo/can.ts";
import type * as Repo from "../src/repo/repo.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import { recorded } from "../src/repo/acting.ts";
import { actBy } from "./fixtures/acts.ts";
import {
  A,
  B,
  OWNER,
  type World,
  ZERO,
  drive,
  ends,
  forkPull,
  jobsNow,
  ownerAnswer,
  person,
  personSeal,
  pushed,
  says,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { type FakeWorkflow, workflow } from "./fixtures/planner-fake.ts";

const STRANGER: Repo.Actor = { accountId: 77, ownerId: null };
const AGENT: Repo.Actor = { accountId: AGENT_IDS + 9, ownerId: OWNER };
/** What every job here asks for. */
const ASKS: NonNullable<FakeWorkflow["jobs"]> = {
  build: { permissions: { contents: "write" }, secrets: ["TOKEN"] },
};
const file = (
  name: string,
  on: NonNullable<FakeWorkflow["on"]>,
  jobs = ASKS,
): { readonly path: string; readonly content: string } =>
  workflow({ name, on, jobs }, `.github/workflows/${name.toLowerCase()}.yml`);
/** One that waits for `workflows`' runs to finish, or as `over` says. */
const after = (name: string, workflows: readonly string[], over: object = {}) =>
  file(name, { workflow_run: { workflows, types: ["completed"], ...over } });

/** All that's queued here, until nothing is: what's read, started, planned and sent. */
async function settle(w: World): Promise<void> {
  for (let n = 0; n < 50; n++) {
    await drive(w);
    const took = await runInDurableObject(
      w.stub,
      async (instance: RepoDomain) => {
        const context = instance.view(reads(env.directory));
        if (context === undefined) throw new Error("not constructed");
        const row = context.sql
          .exec<{ payload: string }>(
            "DELETE FROM actor_queue WHERE messageId = (SELECT messageId FROM actor_queue " +
              "WHERE type IN ('ci/learn', 'ci/trigger') ORDER BY scheduled, messageId LIMIT 1) RETURNING payload",
          )
          .toArray()[0];
        if (row === undefined) return false;
        const m = JSON.parse(row.payload) as CiDefaultOps.Message;
        const now = Date.now();
        if (m.type === "ci/learn")
          await CiDefaultOps.receiveLearn(context, m, now);
        else if (m.type === "ci/trigger")
          await CiDefaultOps.receiveTrigger(context, m, now);
        return true;
      },
    );
    if (!took) return;
  }
  throw new Error("the queue never ran dry");
}

/** `ref` at `oid`, pushed by `by`, and all it sets off as far as its jobs' starts. */
async function push(
  w: World,
  ref: string,
  oid: string,
  by: Repo.Actor = person,
): Promise<void> {
  await withAccess(w, ({ context }) => {
    context.sql.exec(
      "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid",
      ref,
      oid,
    );
  });
  await pushed(w, ref, ZERO, oid, by);
  await settle(w);
}

/** A repository with a secret, its default branch at `A` holding `files`. */
async function repository(files: World["files"]): Promise<World> {
  const w = await world();
  // What's queued is the test's to run (settle). On a busy machine the runtime's own alarm ran some of it first.
  await runInDurableObject(w.stub, async (_, { storage }) => {
    storage.setAlarm = () => Promise.resolve();
    await storage.deleteAlarm();
  });
  w.files = files;
  await withAccess(w, async (access) =>
    CiSecretsOps.putSecret(
      access,
      "token",
      await CiSecretsOps.sealedFor(access.context, "s3cr3t"),
      1,
    ),
  );
  await push(w, "refs/heads/main", A);
  return w;
}

/** Every run, oldest first. */
const runs = (w: World) =>
  withAccess(w, ({ context: { sql } }) =>
    sql
      .exec<{ id: number }>("SELECT run_id AS id FROM ci_runs ORDER BY run_id")
      .toArray()
      .flatMap(({ id }) => CiRunsSql.selectRun(sql, w.repoId, id) ?? []),
  );

/** The only run of workflow `name` so far. */
async function runOf(w: World, name: string) {
  const [run, more] = (await runs(w)).filter((r) => r.workflowName === name);
  if (run === undefined || more !== undefined)
    throw new Error(`not one run of ${name}`);
  return run;
}

/** Workflow `name`'s only run ends, and what that starts does. */
async function finish(
  w: World,
  name: string,
  conclusion = "success",
): Promise<void> {
  const { runId } = await runOf(w, name);
  const job = (await jobsNow(w, runId))["build"]?.id ?? 0;
  await ends(w, job, conclusion);
  await settle(w);
}

/** What the job of workflow `name`'s run was given. */
async function given(w: World, name: string) {
  const { runId, noSecrets } = await runOf(w, name);
  const id = (await jobsNow(w, runId))["build"]?.id ?? 0;
  const job = w.started.findLast((j) => j.jobId === id);
  return {
    secrets: job?.secrets,
    perms: await withAccess(w, ({ context }) =>
      CiRunsSql.selectJobPerms(context.sql, id),
    ),
    why: noSecrets,
  };
}
const NOTHING = { secrets: {}, perms: { contents: "read" } };
const ALL = {
  secrets: { TOKEN: "s3cr3t" },
  perms: { contents: "write" },
  why: null,
};
const FORKS =
  "It was started by a run of pull request #1, which comes from a fork";

const writer = recorded({
  actor: person,
  role: "write",
  relation: "collaborator",
  act: actBy(person),
});
const approve = (w: World, runId: number) =>
  withAccess(w, (a) => CiControlOps.approve(a, writer, runId, Date.now()));

/** Workflow `name`'s only run is run again by the repository's owner, once it's over. */
async function again(w: World, name: string): Promise<void> {
  const { runId } = await runOf(w, name);
  await withAccess(w, (a) => {
    CiControlOps.rerun(a, ownerAnswer, runId, { kind: "all" }, Date.now());
  });
  await settle(w);
}

/** The ref a cache of workflow `name`'s job is kept under. */
async function savesTo(w: World, name: string): Promise<string | undefined> {
  const { runId } = await runOf(w, name);
  const id = (await jobsNow(w, runId))["build"]?.id ?? 0;
  const key = "k-" + String(id);
  const made = await says(
    w,
    id,
    { key, version: "c".repeat(64), size: 5 },
    "/caches",
  );
  expect(made.status, await made.text()).toBe(201);
  return withAccess(
    w,
    ({ context }) =>
      context.sql
        .exec<{ scope: string }>(
          "SELECT scope FROM ci_caches WHERE key = ?",
          key,
        )
        .toArray()[0]?.scope,
  );
}

/** Whether the job of workflow `name`'s run still works for the agent it's for. */
async function cutOff(w: World, name: string): Promise<string | undefined> {
  const { runId, attempt } = await runOf(w, name);
  const id = (await jobsNow(w, runId))["build"]?.id ?? 0;
  return withAccess(w, async (access) => {
    const live = CiRunsSql.jobLive(access.context.sql, runId, id, attempt);
    if (live === undefined) throw new Error("not a running job");
    return cutOffAgent(access, live);
  });
}

const CI = file("CI", ["push"]);
const PULLS = file("CI", ["pull_request"]);

describe("a workflow that waits for another", () => {
  it("starts when that one's run finishes, at the default branch, with the run in github.event", async () => {
    const w = await repository([CI, after("Deploy", ["CI"])]);
    expect((await runs(w)).map((r) => r.workflowName)).toEqual(["CI"]);
    const first = await runOf(w, "CI");
    await finish(w, "CI", "failure");
    const run = await runOf(w, "Deploy");
    // However it ended: `if: github.event.workflow_run.conclusion == 'success'` is the file's to say.
    expect(run).toMatchObject({
      event: "workflow_run",
      headOid: A,
      headBranch: "main",
      triggeringActor: person,
      after: { runId: first.runId, workflow: "CI", number: 1 },
    });
    const job = w.started.at(-1);
    expect(job?.github).toMatchObject({
      ref: "refs/heads/main",
      event: {
        action: "completed",
        workflow: { name: "CI" },
        workflow_run: { id: first.runId, conclusion: "failure", head_sha: A },
      },
    });
    expect(await given(w, "Deploy")).toEqual(ALL);
  });

  it("goes by the names, the branches and the types it asks for", async () => {
    const w = await repository([
      CI,
      after("Main", ["CI"], { branches: ["main"] }),
      after("Others", ["CI"], { "branches-ignore": ["main"] }),
      after("Pattern", ["C*"], { branches: ["feat/**"] }),
      after("Else", ["Lint"]),
      after("Early", ["CI"], { types: ["requested"] }),
      after("Going", ["CI"], { types: ["in_progress"] }),
    ]);
    const named = async () =>
      (await runs(w)).map((r) => r.workflowName).toSorted();
    // Every push starts CI, and CI's run being asked for starts Early at once.
    expect(await named()).toEqual(["CI", "Early"]);
    await finish(w, "CI");
    expect(await named()).toEqual(["CI", "Early", "Going", "Main"]);
    const w2 = await repository(w.files);
    await push(w2, "refs/heads/feat/a/b", B);
    const [, , second] = await runs(w2);
    const at = (await runs(w2)).findLast((r) => r.workflowName === "CI");
    expect(second).toBeDefined();
    const job = (await jobsNow(w2, at?.runId))["build"]?.id ?? 0;
    await ends(w2, job);
    await settle(w2);
    expect((await runs(w2)).map((r) => r.workflowName).toSorted()).toEqual([
      "CI",
      "CI",
      "Early",
      "Early",
      "Going",
      "Others",
      "Pattern",
    ]);
  });

  it("stops at the third in a row", async () => {
    const w = await repository([
      CI,
      after("Two", ["CI"]),
      after("Three", ["Two"]),
      after("Four", ["Three"]),
      after("Five", ["Four"]),
    ]);
    for (const name of ["CI", "Two", "Three", "Four"]) await finish(w, name);
    expect((await runs(w)).map((r) => r.workflowName)).toEqual([
      "CI",
      "Two",
      "Three",
      "Four",
    ]);
    expect(MAX_DEPTH).toBe(3);
  });

  it("starts again when that one is run again and finishes, and not as it's asked for", async () => {
    const w = await repository([
      CI,
      after("Deploy", ["CI"]),
      after("Early", ["CI"], { types: ["requested"] }),
    ]);
    await finish(w, "CI", "failure");
    await again(w, "CI");
    await finish(w, "CI");
    const names = (await runs(w)).map((r) => r.workflowName).toSorted();
    expect(names).toEqual(["CI", "Deploy", "Deploy", "Early"]);
  });

  it("says why it waits for nothing, when its file doesn't say for which", async () => {
    const w = await repository([file("Deploy", { workflow_run: null })]);
    const run = await runOf(w, "Deploy");
    expect(run).toMatchObject({
      event: "workflow_run",
      conclusion: "failure",
    });
    const said = await withAccess(w, ({ context }) =>
      context.sql
        .exec<{ message: string }>("SELECT message FROM ci_annotations")
        .toArray()
        .map((r) => r.message),
    );
    expect(said).toEqual([
      ".github/workflows/deploy.yml: on.workflow_run: it needs `workflows`, the names of the workflows it runs after. " +
        "No other workflow's run starts it until this is fixed.",
    ]);
  });

  it("starts in a repository whose workflows were read before githost knew the event, and says there what's wrong", async () => {
    const w = await repository([
      CI,
      after("Deploy", ["CI"]),
      file("Broken", { workflow_run: null }),
    ]);
    // As a release that only listened left it: nobody was told of the file that waits for nothing. And as one from
    // before that left it: nothing listens, though the files ask for it.
    await withAccess(w, ({ context: { sql } }) => {
      sql.exec("DELETE FROM ci_listeners");
      sql.exec(starts);
      expect(CiDefaultSql.unread(sql, "refs/heads/main")?.commit).toBe(A);
    });
    const told = async () =>
      (await runs(w)).filter((r) => r.workflowName === "Broken").length;
    const before = await told();
    await finish(w, "CI");
    expect(await runOf(w, "Deploy")).toMatchObject({ status: "queued" });
    expect(await told()).toBe(before + 1);
    // Once: what's read again isn't read a third time.
    await finish(w, "Deploy");
    expect(await told()).toBe(before + 1);
  });
});

describe("what a run gets from the one that started it", () => {
  it("is nothing where that one is a fork's: held, it starts nothing, and approved once, all that follow go", async () => {
    const w = await repository([
      PULLS,
      after("Two", ["CI"]),
      after("Three", ["Two"]),
      after("Early", ["CI"], { types: ["requested"] }),
    ]);
    w.roles.set(STRANGER.accountId, null);
    await forkPull(w, STRANGER);
    await settle(w);
    const { runId, conclusion } = await runOf(w, "CI");
    expect(conclusion).toBe("action_required");
    expect(await runs(w)).toHaveLength(1);

    await approve(w, runId);
    await settle(w);
    // Asked for at last: this is the first time it goes.
    expect(await given(w, "Early")).toEqual({ ...NOTHING, why: FORKS });
    await finish(w, "CI");
    expect(await given(w, "Two")).toEqual({ ...NOTHING, why: FORKS });
    await finish(w, "Two");
    expect(await given(w, "Three")).toEqual({ ...NOTHING, why: FORKS });
    // The pull request's cache, never the default branch's, which every branch reads.
    expect(await savesTo(w, "Three")).toBe("refs/pull/1/head");
    // Run again by the repository's owner, it's still the fork's.
    await finish(w, "Three");
    await again(w, "Three");
    expect(await runOf(w, "Three")).toMatchObject({
      attempt: 2,
      triggeringActor: person,
    });
    expect(await given(w, "Three")).toEqual({ ...NOTHING, why: FORKS });
    expect(await savesTo(w, "Three")).toBe("refs/pull/1/head");
  });

  it("gives a fork's no variable of the organization's, nor its jobs an environment's", async () => {
    const w = await repository([PULLS, after("Deploy", ["CI"])]);
    await withAccess(w, ({ context }) => {
      CiSecretsOps.putVariable(
        context,
        undefined,
        { name: "region", value: "eu" },
        1,
      );
    });
    w.roles.set(STRANGER.accountId, "write");
    await forkPull(w, STRANGER);
    await settle(w);
    await finish(w, "CI");
    expect(await given(w, "Deploy")).toEqual({ ...NOTHING, why: FORKS });
    expect(w.started.at(-1)?.vars).toEqual({ REGION: "eu" });
  });

  it("is nothing where that one had none for another reason", async () => {
    const old = [
      file("CI", ["push"], { build: { secrets: ["TOKEN"] } }),
      after("Deploy", ["CI"]),
    ];
    const w = await repository([after("Deploy", ["CI"])]);
    w.filesAt.set(B, old);
    await withAccess(w, ({ context }) => {
      context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/old', ?, NULL)",
        B,
      );
    });
    // A token that may push, and not change workflows.
    await pushed(w, "refs/heads/old", ZERO, B, person, {
      kind: "token",
      id: "t-1",
      scopes: { contents: "write" },
      refs: [],
      paths: [],
    });
    await settle(w);
    await finish(w, "CI");
    expect(await given(w, "Deploy")).toEqual({
      ...NOTHING,
      why: "The run that started it has no secrets either: its workflow file isn't the default branch's, and whoever pushed the commit may not change workflows",
    });
  });

  it("is a branch's cache for a branch's run, whatever secrets it has", async () => {
    const w = await repository([after("Deploy", ["CI"])]);
    w.filesAt.set(B, [CI, after("Deploy", ["CI"])]);
    await push(w, "refs/heads/feature", B);
    await finish(w, "CI");
    expect(await given(w, "Deploy")).toEqual(ALL);
    expect(await savesTo(w, "Deploy")).toBe("refs/heads/feature");
  });

  it("is no way into an environment that doesn't take that one's branch, however many runs on", async () => {
    const files = [
      CI,
      after("Two", ["CI"]),
      file(
        "Ship",
        { workflow_run: { workflows: ["Two"], types: ["completed"] } },
        { build: { environment: { name: "production", deployment: true } } },
      ),
    ];
    const limit = (w: World, names: readonly string[]) =>
      withAccess(w, (access) =>
        AuditActs.byCaller(access, { now: 1 }, () => {
          const { sql } = access.context;
          DeploymentsSql.setRules(
            sql,
            DeploymentsSql.ensureEnvironment(sql, w.repoId, "production", 1),
            {
              reviewers: [],
              preventSelfReview: false,
              waitMinutes: 0,
              refs: {
                policies: names.map((name, i) => ({
                  id: i + 1,
                  name,
                  type: "branch" as const,
                })),
                next: names.length + 1,
              },
            },
            1,
          );
        }),
      );
    /** How Ship's run stands after CI's on `ref`, and what its job says. */
    const shipped = async (
      ref: string,
      takes: readonly string[],
      rerun = false,
    ) => {
      const w = await repository(files.slice(1));
      await limit(w, takes);
      w.filesAt.set(B, [CI]);
      await push(w, ref, B);
      await finish(w, "CI");
      await finish(w, "Two");
      if (rerun) await again(w, "Ship");
      const { runId, attempt, conclusion } = await runOf(w, "Ship");
      expect(attempt).toBe(rerun ? 2 : 1);
      const said = await withAccess(w, ({ context }) =>
        context.sql
          .exec<{ said: string }>(
            "SELECT a.message AS said FROM ci_annotations a JOIN ci_checks c ON c.check_id = a.check_id WHERE c.run_id = ?",
            runId,
          )
          .toArray()
          .map((r) => r.said),
      );
      return { conclusion, said };
    };
    const went = { conclusion: null, said: [] };
    const stopped = await shipped("refs/heads/try-prices", ["main"]);
    expect(stopped.conclusion).toBe("failure");
    expect(stopped.said).toHaveLength(1);
    expect(stopped.said[0]).toContain(
      "production takes deployments only from main, and this run was started by a run for try-prices",
    );
    // With where to change it, which the job's page makes a link.
    expect(stopped.said[0]).toMatch(
      /If that may deploy there, change the environment's rule: https?:\/\/\S+\/settings\/environments\/production$/,
    );
    expect(await shipped("refs/heads/try-prices", ["main", "try-*"])).toEqual(
      went,
    );
    // Run again by the repository's owner, it's still that branch's.
    const rerun = await shipped("refs/heads/try-prices", ["main"], true);
    expect(rerun.conclusion).toBe("failure");
    expect(rerun.said.at(-1)).toContain("started by a run for try-prices");
    // It's this run's branch that isn't taken here, and the first one's that is.
    expect(
      (await shipped("refs/heads/try-prices", ["try-*"])).said[0],
    ).toContain("and this run is for main");
    const main = await repository(files);
    await limit(main, ["main"]);
    await finish(main, "CI");
    await finish(main, "Two");
    expect(await runOf(main, "Ship")).toMatchObject({ conclusion: null });
  });

  it("is nothing at all after a run that never went", async () => {
    const files = [
      file("Target", ["pull_request_target"]),
      after("Deploy", ["CI", "Target"]),
    ];
    // Held in a public repository until an admin allows it: it failed, and never started.
    const w = await repository(files);
    const open = await w.stub.fetch("https://repo/", {
      method: "PATCH",
      headers: {
        authorization: "Bearer " + (await personSeal()),
        "content-type": "application/json",
      },
      body: JSON.stringify({ visibility: "public" }),
    });
    expect(open.status, await open.text()).toBe(200);
    await withAccess(w, ({ context }) => {
      expect(CiTargetOps.heldWhy(context)).not.toBeNull();
    });
    w.roles.set(STRANGER.accountId, null);
    await forkPull(w, STRANGER);
    await settle(w);
    expect((await runs(w)).map((r) => [r.workflowName, r.conclusion])).toEqual([
      ["Target", "failure"],
    ]);
    // Its file couldn't be planned.
    const broken = await repository([
      workflow(
        { name: "CI", on: ["push"], error: "jobs.x: no steps" },
        ".github/workflows/ci.yml",
      ),
      after("Deploy", ["CI"]),
    ]);
    expect((await runs(broken)).map((r) => r.workflowName)).toEqual(["CI"]);
  });

  it("is the first run's time for an agent's: retired between them it may write, stopped and started again it may not", async () => {
    for (const [home, cut] of [
      [{ ended: true, retiredAt: 1 }, undefined],
      [{ resumedAt: 1 }, "was stopped after it began"],
    ] as const) {
      const w = await repository([
        file("CI", { push: { branches: ["feature"] } }),
        after("Two", ["CI"]),
        after("Three", ["Two"]),
      ]);
      // The owner's own push of main ran it too.
      await finish(w, "CI");
      await finish(w, "Two");
      await finish(w, "Three");
      const before = (await runs(w)).length;
      expect(before).toBe(3);
      w.files = [
        file("Test", ["push"]),
        after("Follow", ["Test"]),
        after("Last", ["Follow"]),
      ];
      await push(w, "refs/heads/main", B, AGENT);
      await scheduler.wait(5);
      const between = Date.now();
      await scheduler.wait(5);
      await finish(w, "Test");
      await finish(w, "Follow");
      // Asked as its last run is going: what became of the agent since it set the first one going.
      w.homes.set(AGENT.accountId, {
        ...home,
        ...("retiredAt" in home ? { retiredAt: between } : {}),
        ...("resumedAt" in home ? { resumedAt: between } : {}),
      });
      const why = await cutOff(w, "Last");
      if (cut === undefined) expect(why).toBeUndefined();
      else expect(why).toContain(cut);
    }
  });

  it("goes on after its agent retires, however late, where a schedule began it", async () => {
    const w = await repository([
      file("Nightly", { schedule: [{ cron: "0 3 * * *" }] }),
      after("Two", ["Nightly"]),
      after("Three", ["Two"]),
    ]);
    await withAccess(w, ({ context }) => {
      const { sql } = context;
      const now = Date.now();
      CiDispatchSql.insert(
        sql,
        {
          dispatchId: crypto.randomUUID(),
          eventId: null,
          body: {
            event: "schedule",
            sha: A,
            ref: "refs/heads/main",
            workflows: [".github/workflows/nightly.yml"],
            payload: { schedule: "0 3 * * *" },
          },
          actorId: AGENT.accountId,
          actorOwnerId: AGENT.ownerId,
          act: 0,
        },
        now,
        now,
      );
      CiDispatchOps.arm(sql, now);
    });
    // It retired long before any of these runs.
    w.homes.set(AGENT.accountId, { ended: true, retiredAt: 1 });
    await settle(w);
    await finish(w, "Nightly");
    await finish(w, "Two");
    expect(await cutOff(w, "Three")).toBeUndefined();
  });
});
