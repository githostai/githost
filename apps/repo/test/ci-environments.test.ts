// A job's `environment:` (githost#579): the deployment that records it, and how it follows the job.
import { describe, expect, it } from "vitest";
import saidMigration from "../migrations/deployments/0006-said.sql";
import * as DeploymentsSql from "../src/deployments/deployments-sql.ts";
import { addStatus } from "../src/deployments/deployments-status-ops.ts";
import type * as Acts from "../src/acts/acts.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import {
  A,
  B,
  OWNER,
  type World,
  ZERO,
  drive,
  jobsNow,
  ownerAnswer,
  pushed,
  runNow,
  says,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { type FakeWorkflow, workflow } from "./fixtures/planner-fake.ts";

const production = { name: "production", deployment: true };

/** Every deployment, newest first, each with its statuses oldest first. */
const deployments = (w: World) =>
  withAccess(w, ({ context: { sql } }) =>
    DeploymentsSql.listDeployments(sql, {
      sha: undefined,
      ref: undefined,
      task: undefined,
      environment: undefined,
      before: undefined,
      limit: 100,
      skip: 0,
    }).map((d) => ({
      ...d,
      states: DeploymentsSql.listStatuses(
        sql,
        d.deploymentId,
        undefined,
        100,
        0,
      )
        .map((s) => s.state)
        .toReversed(),
    })),
  );

const report = async (w: World, key: string, body: object) => {
  const res = await says(w, (await jobsNow(w))[key]?.id ?? 0, body);
  return res.status;
};

const running = (w: World, key: string) =>
  report(w, key, { status: "in_progress", steps: [] });

const ended = async (
  w: World,
  key: string,
  conclusion: string,
  more: object = {},
) => {
  const status = await report(w, key, {
    status: "completed",
    conclusion,
    steps: [],
    ...more,
  });
  await drive(w);
  return status;
};

const deploying = async (jobs: FakeWorkflow["jobs"]) => {
  const w = await world();
  w.files = [workflow({ jobs: jobs ?? {} })];
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  return w;
};

const cancel = (w: World) =>
  runNow(w).then(({ runId }) =>
    withAccess(w, (a) => CiControlOps.cancel(a, runId, Date.now(), null)),
  );

describe("a job's environment", () => {
  it("is a deployment from the job's turn on, and follows it to where it went", async () => {
    const w = await deploying({
      build: {},
      ship: { needs: ["build"], environment: production },
    });
    expect(await deployments(w), "before its turn").toEqual([]);
    await ended(w, "build", "success");
    const { id } = (await jobsNow(w))["ship"] ?? { id: 0 };
    const { runId } = await runNow(w);
    const page = `/actions/runs/${String(runId)}/job/${String(id)}`;
    expect(await deployments(w)).toMatchObject([
      {
        sha: A,
        ref: "main",
        environment: "production",
        production: true,
        creator: { accountId: OWNER },
        state: "queued",
        logUrl: expect.stringMatching(page + "$") as unknown,
      },
    ]);
    await running(w, "ship");
    await running(w, "ship");
    expect(
      await report(w, "ship", {
        status: "completed",
        conclusion: "success",
        environmentUrl: "javascript:alert(1)",
      }),
    ).toBe(400);
    await ended(w, "ship", "success", {
      environmentUrl: "https://app.example",
    });
    expect(await deployments(w)).toMatchObject([
      {
        state: "success",
        environmentUrl: "https://app.example",
        logUrl: expect.stringMatching(page + "$") as unknown,
        states: ["queued", "in_progress", "success"],
      },
    ]);
  });

  it("is its workflow's word, whoever ran it again, until somebody else sends a status", async () => {
    const w = await deploying({ ship: { environment: production } });
    await ended(w, "ship", "failure");
    const { runId } = await runNow(w);
    await withAccess(w, (a) =>
      CiControlOps.rerun(a, ownerAnswer, runId, { kind: "failed" }, Date.now()),
    );
    await drive(w);
    await ended(w, "ship", "success", {
      environmentUrl: "https://app.example",
    });
    expect((await deployments(w)).map((d) => d.said)).toEqual([
      "workflow",
      "workflow",
    ]);
    const [newest] = await deployments(w);
    const other: Repo.Actor = { accountId: 78, ownerId: OWNER };
    await withAccess(w, ({ context }) =>
      addStatus(
        context.sql,
        context.entity.repoId,
        newest?.deploymentId ?? 0,
        {
          state: "success",
          description: "",
          environment: "production",
          targetUrl: "",
          logUrl: "",
          environmentUrl: "https://elsewhere.example",
          byJob: false,
          autoInactive: true,
        },
        other,
        Date.now(),
      ),
    );
    const told = (await deployments(w)).map((d) => d.said);
    expect(told).toEqual([other, "workflow"]);
    // The migration that fills what was there before: a job's own, by its job; the rest, by their newest status.
    const filled = await withAccess(w, ({ context: { sql } }) => {
      DeploymentsSql.insertDeployment(sql, {
        repoId: 1,
        sha: A,
        ref: "main",
        task: "deploy",
        payload: {},
        environment: "qa",
        description: "",
        creatorId: OWNER,
        creatorOwnerId: null,
        transient: false,
        production: false,
        createdAt: 1,
      });
      sql.exec(
        "UPDATE ci_checks SET deployment_id = NULL WHERE deployment_id = ?",
        newest?.deploymentId ?? 0,
      );
      for (const c of [
        "said_by_id",
        "said_by_owner_id",
        "said_by_job",
        "said_statuses",
      ])
        sql.exec(`ALTER TABLE deployments DROP COLUMN ${c}`);
      sql.exec(saidMigration);
      return DeploymentsSql.listDeployments(sql, {
        sha: undefined,
        ref: undefined,
        task: undefined,
        environment: undefined,
        before: undefined,
        limit: 100,
        skip: 0,
      }).map((d) => d.said);
    });
    expect(filled).toEqual([undefined, other, "workflow"]);
    // Back on the release before, which knows none of this, somebody sends another address: nobody is named for it.
    const id = newest?.deploymentId ?? 0;
    const after = await withAccess(w, ({ context: { sql } }) => {
      sql.exec(
        "UPDATE deployments SET environment_url = 'https://third.example', statuses = statuses + 1 WHERE deployment_id = ?",
        id,
      );
      return DeploymentsSql.selectDeployment(sql, id);
    });
    expect(after).toMatchObject({
      environmentUrl: "https://third.example",
      said: undefined,
    });
    // The next one names its sender again.
    const named = await withAccess(w, ({ context: { sql, entity } }) => {
      addStatus(
        sql,
        entity.repoId,
        id,
        {
          state: "success",
          description: "",
          environment: "production",
          targetUrl: "",
          logUrl: "",
          environmentUrl: "https://fourth.example",
          byJob: false,
          autoInactive: true,
        },
        other,
        Date.now(),
      );
      return DeploymentsSql.selectDeployment(sql, id)?.said;
    });
    expect(named).toEqual(other);
  });

  it("takes the place of the one before when it succeeds, and only then", async () => {
    const w = await deploying({ ship: { environment: production } });
    await ended(w, "ship", "success");
    await pushed(w, "refs/heads/main", A, B);
    await drive(w);
    await running(w, "ship");
    await ended(w, "ship", "failure");
    expect((await deployments(w)).map((d) => d.state)).toEqual([
      "failure",
      "success",
    ]);
    const { runId } = await runNow(w);
    await withAccess(w, (a) =>
      CiControlOps.rerun(a, ownerAnswer, runId, { kind: "failed" }, Date.now()),
    );
    await drive(w);
    await ended(w, "ship", "success");
    expect((await deployments(w)).map((d) => d.state)).toEqual([
      "success",
      "failure",
      "inactive",
    ]);
  });

  it("is an error when its job is cancelled, and nothing when its file asks for none", async () => {
    const w = await deploying({
      ship: { environment: production },
      look: { environment: { name: "preview", deployment: false } },
    });
    await cancel(w);
    await drive(w);
    await ended(w, "ship", "cancelled");
    expect(await deployments(w)).toMatchObject([
      { environment: "production", state: "error" },
    ]);
    expect(
      await withAccess(
        w,
        ({ context }) =>
          DeploymentsSql.selectEnvironment(context.sql, "preview")?.name,
      ),
    ).toBe("preview");
  });

  it("records nothing for a run that isn't trusted with the repository's secrets", async () => {
    const w = await deploying({ ship: { environment: production } });
    await ended(w, "ship", "success");
    // A token that may push and not change workflows, and a branch whose file differs from main's.
    const pushes: Acts.Credential = {
      kind: "token",
      id: "t-1",
      scopes: { contents: "write" },
      refs: [],
      paths: [],
    };
    const writer: Repo.Actor = { accountId: 78, ownerId: null };
    await withAccess(w, ({ context }) => {
      context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL) ON CONFLICT DO NOTHING",
        A,
      );
    });
    w.filesAt.set(B, [
      workflow({ jobs: { mine: { environment: production } } }),
    ]);
    await pushed(w, "refs/heads/topic", ZERO, B, writer, pushes);
    await drive(w);
    expect((await runNow(w)).noSecrets).not.toBeNull();
    await ended(w, "mine", "success");
    expect((await deployments(w)).map((d) => d.state)).toEqual(["success"]);
  });
});
