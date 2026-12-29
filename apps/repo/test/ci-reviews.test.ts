// An environment's rules (githost#579): a job that deploys there waits for its reviewer and its time,
// from a ref that may, and only then is given the environment's secrets.
import { describe, expect, it } from "vitest";
import * as AuditActs from "../src/audit/audit-acts.ts";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import * as CiEnvironmentSecretsOps from "../src/ci/ci-environment-secrets-ops.ts";
import * as CiReviewsOps from "../src/ci/ci-reviews-ops.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import type * as Ci from "../src/ci/ci.ts";
import * as DeploymentsSql from "../src/deployments/deployments-sql.ts";
import type * as Deployments from "../src/deployments/deployments.ts";
import type * as Acts from "../src/acts/acts.ts";
import * as EventsSql from "../src/events/events-sql.ts";
import * as NotifyRecord from "../src/notify/notify-record.ts";
import type * as Repo from "../src/repo/repo.ts";
import { actOf } from "./fixtures/acts.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";
import {
  A,
  B,
  OWNER,
  type World,
  ZERO,
  drive,
  ends,
  jobsNow,
  ownerAnswer,
  personSeal,
  pushed,
  reportSeal,
  runNow,
  says,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { type FakeWorkflow, workflow } from "./fixtures/planner-fake.ts";

const REVIEWER = 51;
const OTHER = 52;
/** An agent of the owner's, and one it made. */
const AGENT = 1_073_741_901;
const BELOW = 1_073_741_902;
const TEAM = 8_000_001;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const production = { name: "production", deployment: true };
const NONE: Deployments.EnvironmentRules = {
  waitMinutes: 0,
  preventSelfReview: false,
  reviewers: [],
  refs: null,
};
const account = (id: number): Deployments.Reviewer => ({ kind: "account", id });

const call = async (
  w: World,
  method: string,
  path: string,
  body?: object,
  seal?: string,
) => {
  const res = await w.stub.fetch("https://repo" + path, {
    method,
    headers: { authorization: "Bearer " + (seal ?? (await personSeal())) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text === "" ? {} : JSON.parse(text)) as Record<string, unknown>,
  };
};

/** The rules of `production`, as an administrator's PUT would leave them. */
const rules = (w: World, of: Partial<Deployments.EnvironmentRules>) =>
  withAccess(w, (access) =>
    AuditActs.byCaller(access, { now: 1 }, () => {
      const { sql } = access.context;
      const env = DeploymentsSql.ensureEnvironment(
        sql,
        w.repoId,
        "production",
        1,
      );
      DeploymentsSql.setRules(sql, env, { ...NONE, ...of }, 1);
      CiReviewsOps.rulesChanged(sql, env.environmentId, false, Date.now());
      return env.environmentId;
    }),
  );

const SHIP: NonNullable<FakeWorkflow["jobs"]> = {
  build: {},
  ship: { environment: production, secrets: ["TOKEN", "DEPLOY_KEY"] },
};

const ready = async (
  of: Partial<Deployments.EnvironmentRules>,
  jobs: FakeWorkflow["jobs"] = SHIP,
) => {
  const w = await world();
  w.roles.set(OWNER, "admin");
  for (const id of [REVIEWER, OTHER, AGENT, BELOW]) w.roles.set(id, "read");
  const environment = await rules(w, of);
  w.files = [workflow({ jobs })];
  await pushed(w, "refs/heads/main", ZERO, A);
  await drive(w);
  return { w, environment };
};

const reviewsPath = async (w: World) =>
  "/ci/runs/" + String((await runNow(w)).runId) + "/reviews";

const review = async (
  w: World,
  environment: number,
  state: "approved" | "rejected",
  by = REVIEWER,
  note = "",
) =>
  call(
    w,
    "POST",
    await reviewsPath(w),
    { environments: [environment], state, note },
    await personSeal(by),
  );

const waitsFor = async (w: World, key: string) => {
  const id = (await jobsNow(w))[key]?.id ?? 0;
  return withAccess(
    w,
    ({ context }) => CiRunsSql.selectJob(context.sql, w.repoId, id)?.waitsFor,
  );
};

/** The jobs sent to a machine: one that never reports is sent again. */
const sentKeys = (w: World) => [...new Set(w.started.map((j) => j.key))];

describe("an environment with a reviewer", () => {
  it("holds a job, with no machine and no deployment, until one of them approves it", async () => {
    const { w, environment } = await ready({ reviewers: [account(REVIEWER)] });
    expect(sentKeys(w)).toEqual(["build"]);
    expect(await waitsFor(w, "ship")).toMatchObject({
      for: "review",
      environment: "production",
    });
    expect((await runNow(w)).status, "its build is still to run").toBe(
      "waiting",
    );
    await says(w, (await jobsNow(w))["build"]?.id ?? 0, {
      status: "in_progress",
      steps: [],
    });
    expect((await runNow(w)).status).toBe("in_progress");
    const listed = await call(
      w,
      "GET",
      await reviewsPath(w),
      undefined,
      await personSeal(REVIEWER),
    );
    expect(listed.body).toMatchObject({
      waiting: [
        {
          environment: { name: "production", environmentId: environment },
          jobs: [{ state: "waiting" }],
          whyNot: null,
          last: null,
        },
      ],
      decided: [],
    });
    // A re-run of its step changes nothing.
    await drive(w, Date.now() + DAY);
    expect(sentKeys(w)).toEqual(["build"]);

    expect((await review(w, environment, "approved", OTHER)).status).toBe(403);
    expect(sentKeys(w)).toEqual(["build"]);
    const done = await review(w, environment, "approved", REVIEWER, "go on");
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({
      decided: [
        { state: "approved", by: { accountId: REVIEWER }, note: "go on" },
      ],
    });
    await drive(w);
    expect(sentKeys(w)).toEqual(["build", "ship"]);
    // Used up: there's nothing left to approve.
    expect((await review(w, environment, "approved")).status).toBe(422);
  });

  it("fails a job that's rejected, with why, and asks again when it's run again", async () => {
    const { w, environment } = await ready({ reviewers: [account(REVIEWER)] });
    expect(
      (await review(w, environment, "rejected", REVIEWER, "Not on a Friday"))
        .status,
    ).toBe(200);
    await drive(w);
    const { ship } = await jobsNow(w);
    expect(ship).toMatchObject({ status: "completed", conclusion: "failure" });
    const said = await withAccess(w, ({ context }) =>
      CiRunsSql.selectJob(context.sql, w.repoId, ship?.id ?? 0),
    );
    expect(said).toMatchObject({
      output: {
        title: "Rejected",
        summary: expect.stringContaining(
          "production: Not on a Friday",
        ) as unknown,
      },
      // Its run's page reads who rejected it by this.
      environment: { name: "production", deploymentId: null },
    });
    await says(w, (await jobsNow(w))["build"]?.id ?? 0, {
      status: "completed",
      conclusion: "success",
    });
    await drive(w);
    const { runId } = await runNow(w);
    await withAccess(w, (a) =>
      CiControlOps.rerun(a, ownerAnswer, runId, { kind: "failed" }, Date.now()),
    );
    await drive(w);
    expect(await waitsFor(w, "ship")).toMatchObject({ for: "review" });
    expect(sentKeys(w)).toEqual(["build"]);
    await review(w, environment, "approved");
    await drive(w);
    expect(sentKeys(w)).toEqual(["build", "ship"]);
  });

  it("is never approved by a workflow", async () => {
    const { w, environment } = await ready({ reviewers: [account(OWNER)] });
    const { build } = await jobsNow(w);
    const res = await call(
      w,
      "POST",
      await reviewsPath(w),
      { environments: [environment], state: "approved" },
      await reportSeal(w, build?.id ?? 0),
    );
    expect(res.status).toBeGreaterThanOrEqual(401);
    await drive(w);
    expect(sentKeys(w)).toEqual(["build"]);
    // Its starter may, unless the environment says not.
    expect((await review(w, environment, "approved", OWNER)).status).toBe(200);
  });

  it("fails a job nobody approves in 30 days", async () => {
    const { w } = await ready({ reviewers: [account(REVIEWER)] });
    await drive(w, Date.now() + 29 * DAY);
    expect((await jobsNow(w))["ship"]).toMatchObject({ status: "queued" });
    await drive(w, Date.now() + 31 * DAY);
    expect((await jobsNow(w))["ship"]).toMatchObject({ conclusion: "failure" });
  });

  it("leaves nobody waiting when its run is cancelled", async () => {
    const { w, environment } = await ready({ reviewers: [account(REVIEWER)] });
    const { runId } = await runNow(w);
    await withAccess(w, (a) => CiControlOps.cancel(a, runId, Date.now(), null));
    await drive(w);
    expect((await jobsNow(w))["ship"]).toMatchObject({
      conclusion: "cancelled",
    });
    expect((await review(w, environment, "approved")).status).toBe(422);
  });

  it("asks again when its rules change after an approval, and lets a job go when they stop asking", async () => {
    const { w, environment } = await ready({
      reviewers: [account(REVIEWER)],
      waitMinutes: 10,
    });
    await review(w, environment, "approved");
    await drive(w);
    expect(await waitsFor(w, "ship")).toMatchObject({ for: "timer" });
    await rules(w, { reviewers: [account(OTHER)] });
    await drive(w);
    expect(await waitsFor(w, "ship")).toMatchObject({ for: "review" });
    await rules(w, {});
    await drive(w);
    expect(sentKeys(w)).toEqual(["build", "ship"]);
  });

  it("holds no place in its concurrency group while it waits", async () => {
    const group = { group: "deploy", cancelInProgress: false };
    const { w, environment } = await ready(
      { reviewers: [account(REVIEWER)] },
      {
        ship: { environment: production, concurrency: group },
        other: { concurrency: group },
      },
    );
    expect(sentKeys(w)).toEqual(["other"]);
    await review(w, environment, "approved");
    await drive(w);
    expect(await waitsFor(w, "ship")).toMatchObject({ for: "group" });
  });
});

describe("rules that change once a job has met them", () => {
  const group = { group: "deploy", cancelInProgress: false };
  const REVIEWED = { reviewers: [account(REVIEWER)] };

  /** `ship`, approved, behind another run that holds its group; and that run's job. */
  const behind = async () => {
    const w = await world();
    w.roles.set(OWNER, "admin");
    for (const id of [REVIEWER, OTHER]) w.roles.set(id, "read");
    const environment = await rules(w, REVIEWED);
    w.files = [workflow({ jobs: { long: { concurrency: group } } })];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const long = (await jobsNow(w))["long"]?.id ?? 0;
    w.files = [
      workflow({
        jobs: { ship: { environment: production, concurrency: group } },
      }),
    ];
    await pushed(w, "refs/heads/main", A, B);
    await drive(w);
    expect((await review(w, environment, "approved")).status).toBe(200);
    await drive(w);
    expect(await waitsFor(w, "ship")).toMatchObject({ for: "group" });
    const first = async () => {
      await ends(w, long, "success");
      await drive(w);
    };
    return { w, environment, first };
  };
  const states = (w: World) =>
    withAccess(w, ({ context }) =>
      context.sql
        .exec<{ state: string }>(
          "SELECT state FROM deployment_statuses ORDER BY status_id",
        )
        .toArray()
        .map((r) => r.state),
    );

  it("hold it again when its group lets it go, and ask whoever approves now", async () => {
    const { w, environment, first } = await behind();
    await rules(w, { reviewers: [account(OTHER)] });
    await first();
    expect(sentKeys(w)).toEqual(["long"]);
    expect(await waitsFor(w, "ship")).toMatchObject({ for: "review" });
    expect(await states(w)).toEqual(["queued", "inactive"]);
    // It gave its group's place back: another run's job isn't held by one that waits for a person.
    expect(
      await withAccess(w, ({ context }) =>
        context.sql.exec("SELECT id FROM ci_concurrency").toArray(),
      ),
    ).toEqual([]);
    expect((await review(w, environment, "approved")).status).toBe(403);
    expect((await review(w, environment, "approved", OTHER)).status).toBe(200);
    await drive(w);
    expect(sentKeys(w)).toEqual(["long", "ship"]);
    expect(await states(w)).toEqual(["queued", "inactive", "queued"]);
  });

  it("let it go when they're as they were", async () => {
    const { w, first } = await behind();
    await rules(w, REVIEWED);
    await first();
    expect(sentKeys(w)).toEqual(["long", "ship"]);
  });

  it("fail it when its ref may not deploy any more", async () => {
    const { w, first } = await behind();
    await rules(w, {
      ...REVIEWED,
      refs: {
        next: 2,
        policies: [{ id: 1, name: "release/*", type: "branch" }],
      },
    });
    await first();
    expect(sentKeys(w)).toEqual(["long"]);
    expect((await jobsNow(w))["ship"]?.conclusion).toBe("failure");
  });

  it("fail it when the environment is deleted", async () => {
    const { w, first } = await behind();
    expect(
      (await call(w, "DELETE", "/environments/production")).status,
    ).toBeLessThan(300);
    await first();
    expect(sentKeys(w)).toEqual(["long"]);
    expect((await jobsNow(w))["ship"]?.conclusion).toBe("failure");
  });

  it("hold one that waited for a machine, under rules there weren't any of", async () => {
    const w = await world();
    w.roles.set(OWNER, "admin");
    w.roles.set(REVIEWER, "read");
    w.places = 0;
    w.files = [workflow({ jobs: { ship: { environment: production } } })];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    expect(await waitsFor(w, "ship")).toMatchObject({ for: "place" });
    const environment = await rules(w, REVIEWED);
    w.places = 20;
    await drive(w, Date.now() + 10 * MINUTE);
    expect(sentKeys(w)).toEqual([]);
    expect(await waitsFor(w, "ship")).toMatchObject({ for: "review" });
    await review(w, environment, "approved");
    await drive(w, Date.now() + 10 * MINUTE);
    expect(sentKeys(w)).toEqual(["ship"]);
  });
});

describe("an environment's other rules", () => {
  it("holds a job for its time", async () => {
    const { w } = await ready({ waitMinutes: 10 });
    expect(await waitsFor(w, "ship")).toMatchObject({ for: "timer" });
    await drive(w, Date.now() + 9 * MINUTE);
    expect(sentKeys(w)).toEqual(["build"]);
    await drive(w, Date.now() + 11 * MINUTE);
    expect(sentKeys(w)).toEqual(["build", "ship"]);
  });

  it("takes jobs only from the refs it names", async () => {
    const only = (name: string, type: "branch" | "tag" = "branch") => ({
      refs: { policies: [{ id: 1, name, type }], next: 2 },
    });
    const went = async (of: Partial<Deployments.EnvironmentRules>) =>
      sentKeys((await ready(of)).w).includes("ship");
    expect(await went(only("main"))).toBe(true);
    expect(await went(only("ma*"))).toBe(true);
    expect(await went(only("release/*"))).toBe(false);
    expect(await went(only("main", "tag"))).toBe(false);
    expect(await went({ refs: { policies: [], next: 1 } })).toBe(false);
    const { w } = await ready(only("release/*"));
    const { ship } = await jobsNow(w);
    expect(ship?.conclusion).toBe("failure");
    // Nothing is protected here, so nothing deploys: never everything.
    expect(await went({ refs: "protected" })).toBe(false);
  });
});

describe("an environment's secrets", () => {
  const keep = (w: World, environment: string, name: string, value: string) =>
    withAccess(w, async (access) => {
      await CiEnvironmentSecretsOps.put(
        access,
        "admin",
        environment,
        name,
        await CiSecretsOps.sealedFor(access.context, value),
        1,
      );
    });

  it("go to the job that met its rules, over the repository's, and to no other", async () => {
    const { w, environment } = await ready(
      { reviewers: [account(REVIEWER)] },
      {
        build: { secrets: ["TOKEN", "DEPLOY_KEY"] },
        ship: { environment: production, secrets: ["TOKEN", "DEPLOY_KEY"] },
      },
    );
    // Set while it waits: it's given what's there as it goes.
    await withAccess(w, async (access) => {
      await CiSecretsOps.putSecret(
        access,
        "TOKEN",
        await CiSecretsOps.sealedFor(access.context, "the repository's"),
        1,
      );
    });
    await keep(w, "production", "TOKEN", "production's");
    await keep(w, "production", "DEPLOY_KEY", "key");
    await keep(w, "production", "UNNAMED", "not asked for");
    await review(w, environment, "approved");
    await drive(w);
    const by = Object.fromEntries(w.started.map((j) => [j.key, j.secrets]));
    expect(by["build"]).toEqual({});
    expect(by["ship"]).toEqual({ TOKEN: "production's", DEPLOY_KEY: "key" });
  });

  it("go to no run that's given none of the repository's, approved or not", async () => {
    const { w, environment } = await ready({ reviewers: [account(REVIEWER)] });
    await keep(w, "production", "DEPLOY_KEY", "key");
    const pushes: Acts.Credential = {
      kind: "token",
      id: "t-1",
      scopes: { contents: "write" },
      refs: [],
      paths: [],
    };
    await withAccess(w, ({ context }) => {
      context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL) ON CONFLICT DO NOTHING",
        A,
      );
    });
    w.filesAt.set(B, [
      workflow({
        jobs: { mine: { environment: production, secrets: ["DEPLOY_KEY"] } },
      }),
    ]);
    const writer: Repo.Actor = { accountId: 78, ownerId: null };
    await pushed(w, "refs/heads/topic", ZERO, B, writer, pushes);
    await drive(w);
    expect((await runNow(w)).noSecrets).not.toBeNull();
    expect(sentKeys(w), "its rules hold it too").not.toContain("mine");
    await review(w, environment, "approved");
    await drive(w);
    expect(w.started.find((j) => j.key === "mine")?.secrets).toEqual({});
  });

  it("are set and read by name over HTTP, never by value, and go with the environment", async () => {
    const { w } = await ready({ reviewers: [account(REVIEWER)] });
    const sealed = await withAccess(w, async ({ context }) => {
      const s = await CiSecretsOps.sealedFor(context, "key");
      return { encrypted_value: s.encrypted, key_id: s.keyId };
    });
    const at = "/ci/environments/production/secrets";
    expect((await call(w, "PUT", at + "/deploy_key", sealed)).status).toBe(201);
    expect((await call(w, "PUT", at + "/deploy_key", sealed)).status).toBe(204);
    const list = await call(w, "GET", at);
    expect(list.body).toMatchObject({
      totalCount: 1,
      secrets: [{ name: "DEPLOY_KEY", valueBy: OWNER }],
    });
    expect(JSON.stringify(list.body)).not.toContain('key"');
    expect((await call(w, "GET", "/ci/environments/none/secrets")).status).toBe(
      404,
    );
    // Deleting it fails the job that waits there, rather than let it go.
    expect((await call(w, "DELETE", "/environments/production")).status).toBe(
      204,
    );
    await drive(w);
    expect((await jobsNow(w))["ship"]).toMatchObject({ conclusion: "failure" });
    expect(sentKeys(w)).toEqual(["build"]);
    await withAccess(w, ({ context }) => {
      DeploymentsSql.ensureEnvironment(context.sql, w.repoId, "production", 1);
    });
    expect((await call(w, "GET", at)).body).toMatchObject({ totalCount: 0 });
  });
});

describe("an environment's variables", () => {
  const VARS = "/ci/environments/production/variables";
  const set = async (w: World, at: string, name: string, value: string) =>
    expect((await call(w, "POST", at, { name, value })).status).toBe(201);

  it("go to the job that met its rules, over the repository's, and to no other", async () => {
    const { w, environment } = await ready({ reviewers: [account(REVIEWER)] });
    await set(w, "/ci/variables", "REGION", "the repository's");
    await set(w, "/ci/variables", "TIER", "one");
    // Set while it waits: it's given what's there as it goes.
    await set(w, VARS, "REGION", "production's");
    await set(w, VARS, "ADDRESS", "https://example.com");
    await review(w, environment, "approved");
    await drive(w);
    const by = Object.fromEntries(w.started.map((j) => [j.key, j.vars]));
    expect(by["build"]).not.toHaveProperty("ADDRESS");
    expect(by["ship"]).toEqual({
      REGION: "production's",
      TIER: "one",
      ADDRESS: "https://example.com",
    });
  });

  it("go to no run that's given none of the repository's secrets, which still reads the repository's", async () => {
    const { w, environment } = await ready({ reviewers: [account(REVIEWER)] });
    await set(w, "/ci/variables", "TIER", "one");
    await set(w, VARS, "TIER", "production's");
    await set(w, VARS, "ADDRESS", "https://example.com");
    await withAccess(w, ({ context }) => {
      context.sql.exec(
        "INSERT INTO refs (name, oid, peeled) VALUES ('refs/heads/main', ?, NULL) ON CONFLICT DO NOTHING",
        A,
      );
    });
    w.filesAt.set(B, [
      workflow({ jobs: { mine: { environment: production } } }),
    ]);
    const writer: Repo.Actor = { accountId: 78, ownerId: null };
    await pushed(w, "refs/heads/topic", ZERO, B, writer, {
      kind: "token",
      id: "t-1",
      scopes: { contents: "write" },
      refs: [],
      paths: [],
    });
    await drive(w);
    expect((await runNow(w)).noSecrets).not.toBeNull();
    await review(w, environment, "approved");
    await drive(w);
    expect(w.started.find((j) => j.key === "mine")?.vars).toEqual({
      TIER: "one",
    });
  });

  it("are listed, renamed and deleted by name over HTTP, and go with the environment", async () => {
    const { w } = await ready({ reviewers: [account(REVIEWER)] });
    await set(w, VARS, "region", "eu");
    await set(w, VARS, "TIER", "one");
    expect(
      (await call(w, "POST", VARS, { name: "REGION", value: "x" })).status,
    ).toBe(409);
    expect(
      (await call(w, "PATCH", VARS + "/region", { name: "PLACE" })).status,
    ).toBe(204);
    expect(
      (await call(w, "PATCH", VARS + "/PLACE", { name: "TIER" })).status,
    ).toBe(409);
    expect((await call(w, "GET", VARS + "/PLACE")).body).toMatchObject({
      name: "PLACE",
      value: "eu",
    });
    expect((await call(w, "DELETE", VARS + "/TIER")).status).toBe(204);
    expect((await call(w, "DELETE", VARS + "/TIER")).status).toBe(404);
    expect((await call(w, "GET", VARS)).body).toMatchObject({
      totalCount: 1,
      variables: [{ name: "PLACE", value: "eu" }],
    });
    expect(
      (await call(w, "GET", "/ci/environments/none/variables")).status,
    ).toBe(404);
    expect((await call(w, "GET", "/ci/environments")).body).toEqual({
      environments: [{ name: "production", secrets: [], variables: ["PLACE"] }],
      more: false,
    });
    expect((await call(w, "DELETE", "/environments/production")).status).toBe(
      204,
    );
    await withAccess(w, ({ context }) => {
      DeploymentsSql.ensureEnvironment(context.sql, w.repoId, "production", 1);
    });
    expect((await call(w, "GET", VARS)).body).toMatchObject({ totalCount: 0 });
  });

  it("are at most 100, and 256 KiB in all", async () => {
    const { w } = await ready({ reviewers: [account(REVIEWER)] });
    const big = "x".repeat(48 * 1024);
    for (const n of [1, 2, 3, 4, 5]) await set(w, VARS, `BIG_${n}`, big);
    expect(
      (await call(w, "POST", VARS, { name: "BIG_6", value: big })).status,
    ).toBe(422);
    for (let n = 5; n < 100; n++) await set(w, VARS, `V_${n}`, "");
    expect(
      (await call(w, "POST", VARS, { name: "ONE_MORE", value: "" })).status,
    ).toBe(422);
  });
});

describe("changing what an environment holds", () => {
  const WRITER = 77;
  const AT = "/ci/environments/production";
  /** Each way it's changed, in an order in which each finds what it needs. */
  const all = async (w: World, seal: string) => {
    const sealed = await withAccess(w, async ({ context }) => {
      const s = await CiSecretsOps.sealedFor(context, "key");
      return { encrypted_value: s.encrypted, key_id: s.keyId };
    });
    const said: number[] = [];
    for (const [method, path, body] of [
      ["PUT", "/secrets/KEY", sealed],
      ["PUT", "/secrets/KEY", sealed],
      ["DELETE", "/secrets/KEY", undefined],
      ["POST", "/variables", { name: "HOST", value: "a" }],
      ["PATCH", "/variables/HOST", { value: "b" }],
      ["DELETE", "/variables/HOST", undefined],
    ] as const)
      said.push((await call(w, method, AT + path, body, seal)).status);
    return said;
  };
  const DONE = [201, 204, 204, 201, 204, 204];
  const REFUSED = [403, 403, 403, 403, 403, 403];
  /** Someone's token for `scopes` alone. */
  const token = (id: number, scopes: Readonly<Record<string, "write">>) =>
    testSeal({
      iss: "auth",
      key: TEST_KEYS.authPrivate,
      sub: {
        kind: "user",
        id,
        login: "u" + String(id),
        owner: null,
        chain: [],
        token: {
          id: "t",
          scopes,
          repos: "all",
          refs: null,
          paths: null,
          expiresAt: null,
          agentsOrg: null,
        },
        grantVersion: null,
        credential: { kind: "token", id: "t", expiresAt: null },
        session: null,
      },
    });
  const held = async (of: Partial<Deployments.EnvironmentRules>) => {
    const w = await world();
    w.roles.set(OWNER, "admin");
    w.roles.set(WRITER, "write");
    w.roles.set(OTHER, "maintain");
    await rules(w, of);
    return w;
  };

  it("takes only write access where it has no rules", async () => {
    const w = await held({});
    expect(await all(w, await personSeal(WRITER))).toEqual(DONE);
    // It asks nothing of a job by itself: it's about who approves, and nobody does.
    await rules(w, { preventSelfReview: true });
    expect(await all(w, await personSeal(WRITER))).toEqual(DONE);
  });

  it.each([
    ["a reviewer", { reviewers: [account(REVIEWER)] }],
    ["a wait", { waitMinutes: 1 }],
    ["protected branches", { refs: "protected" }],
    ["branches, none named yet", { refs: { policies: [], next: 1 } }],
  ] as const)(
    "takes an administrator where it has %s, whose token needs no more than before",
    async (_, of) => {
      const w = await held(of);
      expect(await all(w, await personSeal(WRITER))).toEqual(REFUSED);
      expect(await all(w, await personSeal(OTHER))).toEqual(REFUSED);
      expect(await all(w, await personSeal())).toEqual(DONE);
      const both = { secrets: "write", variables: "write" } as const;
      expect(await all(w, await token(OWNER, both))).toEqual(DONE);
      expect(await all(w, await token(WRITER, both))).toEqual(REFUSED);
      expect(await all(w, await token(OWNER, { variables: "write" }))).toEqual([
        403, 403, 403, 201, 204, 204,
      ]);
      const said = await call(
        w,
        "DELETE",
        AT + "/variables/HOST",
        undefined,
        await personSeal(WRITER),
      );
      expect(JSON.stringify(said.body)).toContain(
        "this environment has rules, so only an administrator",
      );
      expect(JSON.stringify(said.body)).toContain("role_required");
    },
  );

  it("goes by the rules there are as it's written", async () => {
    const w = await held({});
    await withAccess(w, async (access) => {
      const { encrypted, keyId } = await CiSecretsOps.sealedFor(
        access.context,
        "key",
      );
      const put = CiEnvironmentSecretsOps.put(
        access,
        "write",
        "production",
        "KEY",
        CiSecretsOps.parseSecretPut({
          encrypted_value: encrypted,
          key_id: keyId,
        }),
        2,
      );
      // Given rules while the value is being sealed.
      const { sql } = access.context;
      const env = DeploymentsSql.ensureEnvironment(
        sql,
        w.repoId,
        "production",
        1,
      );
      AuditActs.byCaller(access, { now: 1 }, () =>
        DeploymentsSql.setRules(sql, env, { ...NONE, waitMinutes: 1 }, 1),
      );
      await expect(put).rejects.toMatchObject({ status: 403 });
      expect(
        CiEnvironmentSecretsOps.list(access.context, "production", 9, 0),
      ).toMatchObject({ totalCount: 0 });
    });
  });

  it("leaves a deployment its own HOST when a writer would have it take the repository's", async () => {
    const { w, environment } = await ready({ reviewers: [account(REVIEWER)] });
    w.roles.set(WRITER, "write");
    const writer = await personSeal(WRITER);
    const host = (value: string) => ({ name: "HOST", value });
    expect(
      (await call(w, "POST", AT + "/variables", host("production"))).status,
    ).toBe(201);
    expect(
      (await call(w, "POST", "/ci/variables", host("elsewhere"), writer))
        .status,
    ).toBe(201);
    await review(w, environment, "approved");
    expect(
      (await call(w, "DELETE", AT + "/variables/HOST", undefined, writer))
        .status,
    ).toBe(403);
    await drive(w);
    expect(w.started.find((j) => j.key === "ship")?.vars).toEqual({
      HOST: "production",
    });
  });

  it("is in the audit log, and says who changed a variable last, but never its value", async () => {
    const w = await held({});
    const writer = await personSeal(WRITER);
    const at = AT + "/variables";
    await call(w, "POST", at, { name: "HOST", value: "first.example" }, writer);
    expect((await call(w, "GET", at)).body).toMatchObject({
      variables: [{ name: "HOST", updatedBy: WRITER }],
    });
    await call(w, "PATCH", at + "/HOST", {
      name: "PLACE",
      value: "second.example",
    });
    expect((await call(w, "GET", at + "/PLACE")).body).toMatchObject({
      updatedBy: OWNER,
    });
    await call(w, "DELETE", at + "/PLACE", undefined, writer);
    const entries = await withAccess(w, ({ context }) =>
      context.sql
        .exec<{ entry: string }>("SELECT entry FROM audit_log ORDER BY seq")
        .toArray()
        .map((r) => r.entry)
        .filter((e) => e.includes('"variable"')),
    );
    expect(entries.join()).not.toContain(".example");
    const production = { environment: "production" };
    expect(entries.map((e) => JSON.parse(e) as unknown)).toMatchObject([
      {
        by: { id: WRITER },
        before: null,
        after: { name: "HOST", ...production },
      },
      {
        by: { id: OWNER },
        before: { name: "HOST", ...production },
        after: { name: "PLACE", ...production },
      },
      {
        by: { id: WRITER },
        before: { name: "PLACE", ...production },
        after: null,
      },
    ]);
    // Nothing is said of who saved one before that was kept.
    await withAccess(w, (access) =>
      AuditActs.byCaller(access, { now: 1 }, () => {
        access.context.sql.exec(
          "INSERT INTO ci_environment_variables (environment_id, environment, name, value, created_at, updated_at) " +
            "SELECT environment_id, name, 'OLD', '', 1, 1 FROM environments",
        );
      }),
    );
    const old = await call(w, "GET", at + "/OLD");
    expect(old.status).toBe(200);
    expect(old.body).not.toHaveProperty("updatedBy");
  });
});

describe("who may approve", () => {
  /** Whether `by` may approve a run `starter` started, with these rules. */
  const may = async (
    by: {
      id: number;
      owner?: number;
      chain?: readonly number[];
      teams?: readonly number[];
      inside?: boolean;
    },
    starter: { id: number; owner?: number; chain?: readonly number[] },
    of: Partial<Deployments.EnvironmentRules>,
  ) => {
    const w = await world();
    w.files = [workflow({ jobs: { a: {} } })];
    await pushed(w, "refs/heads/main", ZERO, A, {
      accountId: starter.id,
      ownerId: starter.owner ?? null,
    });
    await drive(w);
    return withAccess(w, ({ context }) => {
      const { sql } = context;
      sql.exec(
        "UPDATE acts SET chain = ? WHERE account_id = ?",
        JSON.stringify(starter.chain ?? []),
        starter.id,
      );
      const run = CiRunsSql.selectRun(
        sql,
        w.repoId,
        sql.exec<{ id: number }>("SELECT MAX(run_id) AS id FROM ci_runs").one()
          .id,
      ) as Ci.RunVal;
      return (
        CiReviewsOps.whyNot(sql, { ...NONE, ...of }, run, {
          act: {
            ...actOf(by.id, by.owner ?? null, { role: "read" }),
            chain: by.chain ?? [],
          },
          teams: by.teams ?? [],
          inside: by.inside ?? true,
        }) === undefined
      );
    });
  };
  const agent = { id: AGENT, owner: OWNER, chain: [OWNER] };
  const below = { id: BELOW, owner: OWNER, chain: [AGENT, OWNER] };
  const person = { id: OTHER };

  it("is someone it names, by themselves or a team, with a role here", async () => {
    const r = { reviewers: [account(REVIEWER)] };
    const team = { reviewers: [{ kind: "team" as const, id: 9 }] };
    expect(await may({ id: REVIEWER }, person, r)).toBe(true);
    expect(await may({ id: OWNER }, person, r)).toBe(false);
    expect(await may({ id: REVIEWER, inside: false }, person, r)).toBe(false);
    expect(await may({ id: REVIEWER, teams: [9] }, person, team)).toBe(true);
    expect(await may({ id: REVIEWER, teams: [8] }, person, team)).toBe(false);
  });

  it("is an agent only when it's named itself, and never on its own line's run", async () => {
    const owner = {
      reviewers: [account(OWNER), { kind: "team" as const, id: 9 }],
    };
    const itself = { reviewers: [account(AGENT)] };
    expect(await may({ ...agent, teams: [9] }, person, owner)).toBe(false);
    expect(await may(agent, person, itself)).toBe(true);
    expect(await may(agent, agent, itself), "its own").toBe(false);
    expect(await may(agent, below, itself), "one it made").toBe(false);
    expect(
      await may(below, agent, { reviewers: [account(BELOW)] }),
      "its maker's",
    ).toBe(false);
  });

  it("is the starter's person, unless whoever started it may not approve it", async () => {
    const r = {
      reviewers: [account(OWNER), account(AGENT), account(REVIEWER)],
    };
    const strict = { ...r, preventSelfReview: true };
    expect(await may({ id: OWNER }, agent, r)).toBe(true);
    expect(await may({ id: OWNER }, { id: OWNER }, r)).toBe(true);
    expect(await may({ id: OWNER }, { id: OWNER }, strict)).toBe(false);
    expect(await may({ id: OWNER }, agent, strict)).toBe(false);
    expect(await may(agent, { id: OWNER }, strict)).toBe(false);
    expect(await may({ id: REVIEWER }, agent, strict)).toBe(true);
  });
});

describe("setting an environment's rules", () => {
  const put = {
    waitMinutes: 5,
    preventSelfReview: true,
    reviewers: [account(REVIEWER)],
    refs: "patterns",
  };

  it("is an administrator's, whole each time, and in the audit log with what it was", async () => {
    const w = await world();
    w.roles.set(OWNER, "admin");
    w.roles.set(REVIEWER, "write");
    const env = "/environments/staging%2Feu";
    expect(
      (await call(w, "PUT", env, put, await personSeal(REVIEWER))).status,
    ).toBe(403);
    // The fixture's Tenant has no roles batch: with nobody new to look up, none is asked.
    const made = await call(w, "PUT", env, { ...put, reviewers: [] });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(made.body).toMatchObject({
      name: "staging/eu",
      rules: { waitMinutes: 5, refs: { policies: [], next: 1 } },
    });
    const refs = env + "/refs";
    const main = { name: "main", type: "branch" };
    expect((await call(w, "POST", refs, main)).status).toBe(201);
    expect((await call(w, "POST", refs, main)).status).toBe(409);
    expect((await call(w, "PUT", refs + "/1", { name: "v*" })).status).toBe(
      200,
    );
    expect(
      (await call(w, "PUT", env, { ...put, reviewers: [] })).body,
      "a PUT keeps its names and patterns",
    ).toMatchObject({ rules: { refs: { policies: [{ name: "v*" }] } } });
    expect((await call(w, "DELETE", refs + "/1")).status).toBe(200);
    expect((await call(w, "DELETE", refs + "/1")).status).toBe(404);
    for (const wrong of [
      { ...put, waitMinutes: 43_201 },
      { ...put, waitMinutes: -1 },
      {
        ...put,
        reviewers: Array.from({ length: 7 }, (_, i) => account(i + 1)),
      },
      { ...put, reviewers: [account(5), account(5)] },
    ])
      expect((await call(w, "PUT", env, wrong)).status).toBe(422);
    const entries = await withAccess(w, ({ context }) =>
      context.sql
        .exec<{ entry: string }>("SELECT entry FROM audit_log ORDER BY seq")
        .toArray()
        .map((r) => r.entry)
        .filter((e) => e.includes("staging/eu")),
    );
    expect(entries.length).toBe(4);
    expect(entries.at(-1)).toContain("v*");
  });
});

describe("keeping an environment to the first name", () => {
  it("is one change with the choice, refused whole where the name can't be one (githost#1128)", async () => {
    const w = await world();
    w.roles.set(OWNER, "admin");
    const env = "/environments/live";
    const rules = {
      waitMinutes: 0,
      preventSelfReview: false,
      reviewers: [],
      refs: null,
    };
    const main = { name: "main", type: "branch" };
    expect((await call(w, "PUT", env, rules)).status).toBe(200);
    for (const refs of [
      { name: "", type: "branch" },
      { name: "refs/tags/v1", type: "tag" },
    ]) {
      expect((await call(w, "PUT", env, { ...rules, refs })).status).toBe(422);
      expect((await call(w, "GET", env)).body).toMatchObject({ rules });
    }
    expect(
      (await call(w, "PUT", env, { ...rules, refs: main })).body,
    ).toMatchObject({
      rules: { refs: { policies: [{ id: 1, ...main }], next: 2 } },
    });
    // One more beside it, and never the same one twice.
    const tag = { name: "v*", type: "tag" };
    expect(
      (await call(w, "PUT", env, { ...rules, refs: tag })).body,
    ).toMatchObject({ rules: { refs: { policies: [main, tag] } } });
    expect((await call(w, "PUT", env, { ...rules, refs: main })).status).toBe(
      409,
    );
  });
});

/** What the run's events of `type` put in each Inbox: whose, why, on what, and the ask as it stands. */
const told = (
  w: World,
  type: "runs.review_requested" | "runs.reviewed" | "runs.completed",
) =>
  withAccess(w, ({ context }) => {
    const out: unknown[] = [];
    for (const event of EventsSql.selectAfter(context.sql, 0, 1000))
      if (event.type === type)
        NotifyRecord.record(context, event, {
          put: (dest, item) => {
            if (item.type !== "inbox/delivery") return;
            const { delivery: d } = item;
            out.push({
              to: Number(dest.replace("inbox:", "")),
              reason: d.reason,
              title: d.subject.title,
              now:
                Object.values(d.state?.now ?? {})[0] === "" ? "over" : "asks",
              facet: Object.keys(d.state?.now ?? {})[0],
            });
          },
        });
    return out;
  });

describe("an environment's reviewers are told", () => {
  const FACET = "approval:environment";

  it("once for a run, however many of its jobs wait there, and that it's over once one settles it", async () => {
    const { w, environment } = await ready(
      { reviewers: [account(REVIEWER), account(OTHER)] },
      {
        east: { environment: production },
        west: { environment: production },
      },
    );
    const title = "Deploy to production: " + (await runNow(w)).title;
    const asks = [REVIEWER, OTHER].map((to) => ({
      to,
      reason: "approval_requested",
      title,
      now: "asks",
      facet: FACET,
    }));
    expect(await told(w, "runs.review_requested")).toEqual(asks);
    // Another step of the run, days on, asks nobody again.
    await drive(w, Date.now() + DAY);
    expect(await told(w, "runs.review_requested")).toEqual(asks);
    expect(await told(w, "runs.reviewed")).toEqual([]);

    await review(w, environment, "approved");
    await drive(w);
    // The one who approved it has seen it: a look, for no reason.
    expect(await told(w, "runs.reviewed")).toEqual([
      { ...asks[1], now: "over" },
      { ...asks[0], reason: null, now: "over" },
    ]);
  });

  it("only those who may approve this run, whoever started it among them unless it's kept from them", async () => {
    const reviewers = [account(OWNER), account(REVIEWER)];
    const self = await ready({ reviewers });
    expect(await told(self.w, "runs.review_requested")).toMatchObject([
      { to: OWNER },
      { to: REVIEWER },
    ]);
    const other = await ready({ reviewers, preventSelfReview: true });
    expect(await told(other.w, "runs.review_requested")).toMatchObject([
      { to: REVIEWER },
    ]);
  });

  it("again when the rules name others, and no longer those they don't", async () => {
    const { w } = await ready({ reviewers: [account(REVIEWER)] });
    await rules(w, { reviewers: [account(OTHER)] });
    await drive(w);
    expect(await told(w, "runs.reviewed")).toMatchObject([
      { to: REVIEWER, now: "over" },
    ]);
    expect(await told(w, "runs.review_requested")).toMatchObject([
      { to: REVIEWER, now: "asks" },
      { to: OTHER, now: "asks" },
    ]);
  });

  it("and whoever started a run that's rejected hears who did it, and why", async () => {
    const { w, environment } = await ready({ reviewers: [account(REVIEWER)] });
    await review(w, environment, "rejected", REVIEWER, "It charges twice.");
    const { build } = await jobsNow(w);
    await ends(w, build?.id ?? 0, "success");
    await drive(w);
    expect(await told(w, "runs.completed")).toEqual([
      expect.objectContaining({
        to: OWNER,
        reason: "ci_activity",
        title: expect.stringMatching(
          /rejected this deployment to production: It charges twice\.$/,
        ) as string,
      }),
    ]);
    expect(await told(w, "runs.reviewed")).toMatchObject([
      { to: REVIEWER, reason: null, now: "over" },
    ]);
  });

  it("a team's people through the queue, by the team's id", async () => {
    const { w } = await ready({
      reviewers: [{ kind: "team", id: TEAM }, account(OTHER)],
    });
    const queued = await withAccess(w, ({ context }) => {
      const event = EventsSql.selectAfter(context.sql, 0, 1000).find(
        (e) => e.type === "runs.review_requested",
      );
      if (event === undefined) throw new Error("nobody was asked");
      const to: string[] = [];
      NotifyRecord.recordTeamPage(
        context,
        event,
        { put: (dest) => to.push(dest) },
        [OTHER, REVIEWER],
      );
      return { teams: event.payload["teams"], to };
    });
    // One named themselves too is told once.
    expect(queued).toEqual({
      teams: [TEAM],
      to: ["inbox:" + String(REVIEWER)],
    });
  });
});
