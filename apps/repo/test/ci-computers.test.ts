// Workflow jobs on people's own computers (githost#463): who may offer a computer to a repository, how
// a `self-hosted` job is sent to one and taken by it, and that each job's report claims are taken only
// from whatever handed it to its machine.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import { describe, expect, it } from "vitest";
import type * as Repo from "../src/repo/repo.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Ci from "../src/ci/ci.ts";
import * as AuditActs from "../src/audit/audit-acts.ts";
import * as CiComputersOps from "../src/ci/ci-computers-ops.ts";
import * as CiComputersSql from "../src/ci/ci-computers-sql.ts";
import * as DeploymentsSql from "../src/deployments/deployments-sql.ts";
import * as CiSql from "../src/ci/ci-sql.ts";
import * as CiPlansSql from "../src/ci/ci-plans-sql.ts";
import {
  A,
  OWNER,
  ZERO,
  drive,
  jobsNow,
  personSeal,
  pushed,
  reportSeal,
  world,
  type World,
  withAccess,
} from "./fixtures/ci-world.ts";
import { workflow } from "./fixtures/planner-fake.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const AGENT = 2 ** 40 + 7;
/** Someone who pushes here, with the role each test gives them. */
const PUSHER = 77;

/** `fn` on the repository's own rows, inside its object. */
const inRepo = <T>(w: World, fn: (context: Repo.Context) => T): Promise<T> =>
  runInDurableObject(w.stub, (instance: RepoDomain) => {
    const context = instance.view(reads(env.directory));
    if (context === undefined) throw new Error("not constructed");
    return fn(context);
  });

const offer: Ci.ComputerOffer = {
  ownerId: OWNER,
  name: "studio",
  os: "macos",
  arch: "arm64",
};

/** An agent of OWNER's, which administers the repository through the Tenant's answer. */
const agentSeal = (): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "agent",
      id: AGENT,
      login: "acme-agent",
      owner: OWNER,
      chain: [OWNER],
      token: null,
      grantVersion: 1,
      credential: { kind: "signed-in" },
      session: null,
    },
  });

/** OWNER on a fine-grained token that may administer every repository. */
const tokenSeal = (): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: {
      kind: "user",
      id: OWNER,
      login: "acme",
      owner: null,
      chain: [],
      token: {
        id: "t1",
        scopes: { administration: "write" },
        repos: "all",
        refs: null,
        paths: null,
        expiresAt: null,
        agentsOrg: null,
      },
      grantVersion: null,
      credential: { kind: "signed-in" },
      session: null,
    },
  });

/** A computer's own seal, as auth's verify answers for its credential. */
const runnerSeal = (runner: string): Promise<string> =>
  testSeal({
    iss: "auth",
    key: TEST_KEYS.authPrivate,
    sub: { kind: "runner", runner, owner: OWNER, queues: [] },
  });

/** The claims repo makes for a computer's job, as takeOnComputer signs them. */
const repoReportSeal = (w: World, jobId: number): Promise<string> =>
  testSeal({
    iss: "repo",
    key: TEST_KEYS.repoPrivate,
    sub: { kind: "report", repoId: w.repoId, job: jobId },
  });

const call = async (
  w: World,
  method: string,
  path: string,
  seal: string,
  body?: unknown,
): Promise<Response> =>
  w.stub.fetch("https://repo" + path, {
    method,
    headers: { authorization: "Bearer " + seal },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const offered = async (w: World, runnerId = "rstudio", o = offer) => {
  const res = await call(
    w,
    "PUT",
    "/ci/computers/" + runnerId,
    await personSeal(),
    o,
  );
  expect(res.status).toBe(200);
};

/** A push's run with one `self-hosted` job asking for a Mac: its id once the pump has had it. */
async function selfHosted(w: World, by?: Repo.Actor): Promise<number> {
  w.files = [workflow({ jobs: { build: { computer: { os: "macos" } } } })];
  await pushed(w, "refs/heads/main", ZERO, A, by);
  await drive(w);
  const id = (await jobsNow(w))["build"]?.id;
  if (id === undefined) throw new Error("a build job");
  return id;
}

describe("a computer offered to a repository", () => {
  it("is offered by an admin as a person, and taken off by any admin, agents included", async () => {
    const w = await world();
    w.roles.set(AGENT, "admin");
    const byAgent = await call(
      w,
      "PUT",
      "/ci/computers/rstudio",
      await agentSeal(),
      offer,
    );
    expect(byAgent.status).toBe(403);
    const byToken = await call(
      w,
      "PUT",
      "/ci/computers/rstudio",
      await tokenSeal(),
      offer,
    );
    expect(byToken.status).toBe(403);
    await offered(w);
    const list = await call(w, "GET", "/ci/computers", await personSeal());
    expect((await list.json<Ci.Computer[]>()).map((c) => c.runnerId)).toEqual([
      "rstudio",
    ]);
    const off = await call(
      w,
      "DELETE",
      "/ci/computers/rstudio",
      await agentSeal(),
    );
    expect(off.status).toBe(204);
    const after = await call(w, "GET", "/ci/computers", await personSeal());
    expect(await after.json()).toEqual([]);
  });

  it("goes by the name its own queue says its owner gave it, and no other owner's", async () => {
    const w = await world();
    await offered(w);
    const rename = async (owner: number, name: unknown) =>
      (
        await call(
          w,
          "PUT",
          "/ci/computers/rstudio/name",
          await testSeal({
            iss: "repo",
            key: TEST_KEYS.repoPrivate,
            sub: { kind: "service", purpose: "computer-name", for: owner },
          }),
          { name },
        )
      ).status;
    const names = async () =>
      (
        await (
          await call(w, "GET", "/ci/computers", await personSeal())
        ).json<Ci.Computer[]>()
      ).map((c) => c.name);
    expect(await rename(PUSHER, "Mine")).toBe(204);
    expect(await names()).toEqual(["studio"]);
    expect(await rename(OWNER, "")).toBe(422);
    expect(await rename(OWNER, "Kit's Mac")).toBe(204);
    expect(await names()).toEqual(["Kit's Mac"]);
  });

  it("matches by system and processor", async () => {
    const w = await world();
    await offered(w, "rmac");
    await offered(w, "rlinux", {
      ...offer,
      name: "box",
      os: "linux",
      arch: "x64",
    });
    const ids = (asks: Parameters<typeof CiComputersSql.selectMatching>[1]) =>
      inRepo(w, (ctx) =>
        CiComputersSql.selectMatching(ctx.sql, asks).map((c) => c.runnerId),
      );
    expect(await ids({ os: "macos" })).toEqual(["rmac"]);
    expect(await ids({ arch: "x64" })).toEqual(["rlinux"]);
    expect((await ids({})).sort()).toEqual(["rlinux", "rmac"]);
  });
});

describe("a self-hosted job", () => {
  it("fails at once, saying so, when no computer is offered", async () => {
    const w = await world();
    const jobId = await selfHosted(w);
    expect(w.toComputers).toEqual([]);
    const job = await inRepo(w, (ctx) => CiPlansSql.selectJob(ctx.sql, jobId));
    expect(job?.phase).not.toBe("starting");
    expect(job?.sentAt).toBeNull();
    expect(w.started).toEqual([]);
  });

  it("goes to a matching computer with no place asked, is taken only by it, and reports only on repo's claims", async () => {
    const w = await world();
    await offered(w);
    const jobId = await selfHosted(w);
    expect(w.toComputers).toEqual([{ runnerId: "rstudio", jobId }]);
    // No container, and no place among githost's.
    expect(w.started).toEqual([]);
    expect(w.asks.flatMap((a) => [...a.wants, ...a.holds])).not.toContain(
      String(jobId),
    );

    const path = "/ci/computer-jobs/" + String(jobId) + "/take";
    expect(
      (await call(w, "POST", path, await runnerSeal("rother"))).status,
    ).toBe(403);
    const taken = await call(w, "POST", path, await runnerSeal("rstudio"));
    expect(taken.status).toBe(200);
    const job = await taken.json<{
      jobId: number;
      reportToken: string;
      computer: string;
      keys?: unknown;
    }>();
    expect(job.jobId).toBe(jobId);
    expect(job.computer).toBe("studio");
    expect(job.reportToken).not.toBe("");
    expect(job.keys).toBeUndefined();
    // The job names the computer it went to, and runs under self-hosted's labels.
    const check = await inRepo(w, (ctx) =>
      CiSql.selectCheck(ctx.sql, ctx.entity.repoId, jobId),
    );
    expect(check?.ranOn?.name).toBe("studio");
    expect(check?.ranOn?.labels[0]).toBe("self-hosted");

    // The engine's claims are refused for a computer's job, and repo's taken.
    const report = { status: "in_progress" };
    expect(
      (
        await call(
          w,
          "POST",
          "/ci/running/" + String(jobId),
          await reportSeal(w, jobId),
          report,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          w,
          "POST",
          "/ci/running/" + String(jobId),
          job.reportToken,
          report,
        )
      ).status,
    ).toBe(200);
  });

  it("is refused repo's claims when it runs in a Container", async () => {
    const w = await world();
    w.files = [workflow({ jobs: { build: {} } })];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const jobId = (await jobsNow(w))["build"]?.id ?? 0;
    const res = await call(
      w,
      "POST",
      "/ci/running/" + String(jobId),
      await repoReportSeal(w, jobId),
      { status: "in_progress" },
    );
    expect(res.status).toBe(403);
  });

  it("isn't handed over once its environment's rules have changed since it was sent", async () => {
    const w = await world();
    await offered(w);
    w.files = [
      workflow({
        jobs: {
          ship: {
            computer: { os: "macos" },
            environment: { name: "production", deployment: true },
          },
        },
      }),
    ];
    await pushed(w, "refs/heads/main", ZERO, A);
    await drive(w);
    const jobId = (await jobsNow(w))["ship"]?.id ?? 0;
    expect(w.toComputers).toHaveLength(1);
    await withAccess(w, (access) =>
      AuditActs.byCaller(access, { now: 1 }, () => {
        const { sql } = access.context;
        const env = DeploymentsSql.ensureEnvironment(
          sql,
          w.repoId,
          "production",
          1,
        );
        DeploymentsSql.setRules(
          sql,
          env,
          { ...env.rules, reviewers: [{ kind: "account", id: 51 }] },
          1,
        );
      }),
    );
    const refused = await call(
      w,
      "POST",
      "/ci/computer-jobs/" + String(jobId) + "/take",
      await runnerSeal("rstudio"),
    );
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("rules changed");
    await drive(w);
    expect((await jobsNow(w))["ship"]?.status).toBe("queued");
    expect(w.toComputers).toHaveLength(1);
  });

  it("isn't handed over once whoever set it going can't push any more", async () => {
    const w = await world();
    await offered(w);
    w.roles.set(PUSHER, "write");
    const jobId = await selfHosted(w, { accountId: PUSHER, ownerId: null });
    w.roles.set(PUSHER, "read");
    const refused = await call(
      w,
      "POST",
      "/ci/computer-jobs/" + String(jobId) + "/take",
      await runnerSeal("rstudio"),
    );
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("can't push to this repository");
    // It ended there, rather than being sent again.
    expect((await jobsNow(w))["build"]?.status).toBe("completed");
  });

  it("isn't handed to a computer taken off since it was sent", async () => {
    const w = await world();
    await offered(w);
    const jobId = await selfHosted(w);
    await call(w, "DELETE", "/ci/computers/rstudio", await personSeal());
    const res = await call(
      w,
      "POST",
      "/ci/computer-jobs/" + String(jobId) + "/take",
      await runnerSeal("rstudio"),
    );
    expect(res.status).toBe(403);
    expect((await jobsNow(w))["build"]?.status).not.toBe("completed");
  });

  it("goes to another once whoever offered its computer administers the repository no more", async () => {
    const w = await world();
    // Offered by someone who administers the repository by a role, not by owning it.
    w.roles.set(PUSHER, "admin");
    await inRepo(w, (ctx) =>
      CiComputersSql.putComputer(ctx.sql, {
        ...offer,
        runnerId: "rstudio",
        offeredBy: PUSHER,
        offeredAt: Date.now(),
      }),
    );
    const jobId = await selfHosted(w, { accountId: PUSHER, ownerId: null });
    expect(w.toComputers).toEqual([{ runnerId: "rstudio", jobId }]);
    await offered(w, "rspare", { ...offer, name: "spare" });
    // Their role is cut to write: they can still push, and set the job going, but not offer.
    w.roles.set(PUSHER, "write");
    const take = (runner: string) =>
      runnerSeal(runner).then((seal) =>
        call(w, "POST", "/ci/computer-jobs/" + String(jobId) + "/take", seal),
      );
    expect((await take("rstudio")).status).toBe(403);
    expect(
      await inRepo(w, (ctx) =>
        CiComputersSql.selectComputers(ctx.sql).map((c) => c.runnerId),
      ),
    ).toEqual(["rspare"]);
    await drive(w);
    expect(w.toComputers.at(-1)).toEqual({ runnerId: "rspare", jobId });
    expect((await take("rspare")).status).toBe(200);
  });

  it("isn't handed to a computer taken off while it's being handed over", async () => {
    const w = await world();
    await offered(w);
    w.roles.set(PUSHER, "write");
    const jobId = await selfHosted(w, { accountId: PUSHER, ownerId: null });
    const sql = await inRepo(w, (ctx) => ctx.sql);
    // Taken off as the take waits to hear whether whoever pushed still can: past its first look at the
    // list, and before the job is the computer's, so the withdrawal leaves the job alone.
    const has = w.roles.has.bind(w.roles);
    let asked = 0;
    w.roles.has = (id) => {
      if (id === PUSHER) {
        asked += 1;
        CiComputersSql.deleteComputer(sql, "rstudio");
      }
      return has(id);
    };
    const res = await call(
      w,
      "POST",
      "/ci/computer-jobs/" + String(jobId) + "/take",
      await runnerSeal("rstudio"),
    );
    expect(asked).toBeGreaterThan(0);
    expect(res.status).toBe(403);
    const job = await inRepo(w, (ctx) => CiPlansSql.selectJob(ctx.sql, jobId));
    expect(job?.phase).toBe("starting");
  });

  it("ends when its computer is taken off the repository", async () => {
    const w = await world();
    await offered(w);
    const jobId = await selfHosted(w);
    const taken = await call(
      w,
      "POST",
      "/ci/computer-jobs/" + String(jobId) + "/take",
      await runnerSeal("rstudio"),
    );
    expect(taken.status).toBe(200);
    const { reportToken } = await taken.json<{ reportToken: string }>();
    const running = "/ci/running/" + String(jobId);
    expect(
      (await call(w, "POST", running, reportToken, { status: "in_progress" }))
        .status,
    ).toBe(200);
    await call(w, "DELETE", "/ci/computers/rstudio", await personSeal());
    // Told to stop, as a person's cancel tells it, with the reason on it now: its runner ends it,
    // so its log is still taken whole.
    const told = await inRepo(w, (ctx) => ({
      plan: CiPlansSql.selectJob(ctx.sql, jobId),
      check: CiSql.selectCheck(ctx.sql, ctx.entity.repoId, jobId),
    }));
    expect(told.plan?.cancelAt).not.toBeNull();
    expect(told.check?.status).toBe("in_progress");
    expect(told.check?.output.annotations).toBe(1);
    const answer = await call(w, "POST", running, reportToken, {
      status: "in_progress",
    });
    expect(await answer.json()).toMatchObject({ cancel: true });
    expect((await call(w, "POST", running + "/log", reportToken)).status).toBe(
      200,
    );
    expect(
      (
        await call(w, "POST", running, reportToken, {
          status: "completed",
          conclusion: "success",
          outputs: { built: "yes" },
        })
      ).status,
    ).toBe(200);
    // A success said after it was told to stop lands as cancelled, and passes no outputs on.
    const job = (await jobsNow(w))["build"];
    expect([job?.status, job?.conclusion]).toEqual(["completed", "cancelled"]);
    const plan = await inRepo(w, (ctx) => CiPlansSql.selectJob(ctx.sql, jobId));
    expect(plan?.outputs).toEqual({});
  });

  it("ends at once when its computer is gone", async () => {
    const w = await world();
    await offered(w);
    const jobId = await selfHosted(w);
    const taken = await call(
      w,
      "POST",
      "/ci/computer-jobs/" + String(jobId) + "/take",
      await runnerSeal("rstudio"),
    );
    expect(taken.status).toBe(200);
    await inRepo(w, (ctx) =>
      CiComputersOps.computerGone(
        { context: ctx, claims: undefined, iss: undefined },
        "rstudio",
        Date.now(),
      ),
    );
    const job = (await jobsNow(w))["build"];
    expect([job?.status, job?.conclusion]).toEqual(["completed", "cancelled"]);
  });

  it("ends when its computer's queue refuses the next one, whoever took the repository off there", async () => {
    const w = await world();
    await offered(w);
    const running = await selfHosted(w);
    const taken = await call(
      w,
      "POST",
      "/ci/computer-jobs/" + String(running) + "/take",
      await runnerSeal("rstudio"),
    );
    expect(taken.status).toBe(200);
    // Another that matches, last in turn: the one that refuses is asked first.
    await offered(w, "rspare", { ...offer, name: "spare" });
    await inRepo(w, (ctx) =>
      CiComputersSql.setTried(ctx.sql, "rspare", Date.now() + 60_000),
    );
    w.computerAnswer = (id) => ({
      kind: id === "rstudio" ? "not-offered" : "taken",
    });
    const next = await selfHosted(w);
    expect(next).not.toBe(running);
    // The one refused isn't ended with the computer's own: it goes to the other.
    expect(w.toComputers.slice(-2)).toEqual([
      { runnerId: "rstudio", jobId: next },
      { runnerId: "rspare", jobId: next },
    ]);
    expect((await jobsNow(w))["build"]?.status).toBe("queued");
    const ended = await inRepo(w, (ctx) =>
      CiSql.selectCheck(ctx.sql, ctx.entity.repoId, running),
    );
    expect([ended?.status, ended?.conclusion]).toEqual([
      "completed",
      "cancelled",
    ]);
    // The withdrawal's second half comes after, and finds nothing left to do.
    const off = await call(
      w,
      "DELETE",
      "/ci/computers/rstudio",
      await personSeal(),
    );
    expect(off.status).toBe(204);
  });

  it("passes over a computer that's offline, and takes one whose queue refuses off the list", async () => {
    const w = await world();
    await offered(w);
    w.computerAnswer = () => ({ kind: "offline" });
    const jobId = await selfHosted(w);
    const waiting = await inRepo(w, (ctx) =>
      CiPlansSql.selectJob(ctx.sql, jobId),
    );
    expect(waiting?.phase).toBe("starting");
    expect(waiting?.error).toContain("studio is offline");
    // Its page says so too, and it waits a night out: a Container's job would have failed by then.
    const shown = await inRepo(w, (ctx) =>
      CiSql.selectCheck(ctx.sql, ctx.entity.repoId, jobId),
    );
    expect(shown?.waitsFor).toMatchObject({
      for: "computer",
      error: "studio is offline",
    });
    const morning = Date.now() + 9 * 3_600_000;
    await drive(w, morning);
    expect((await jobsNow(w))["build"]?.status).toBe("queued");

    w.computerAnswer = () => ({ kind: "not-offered" });
    await drive(w, morning + 60_000);
    expect(
      await inRepo(w, (ctx) => CiComputersSql.selectComputers(ctx.sql)),
    ).toEqual([]);
  });
});
