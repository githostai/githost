// A computer's workflow jobs at its RunnerQueue (githost#463), through its routes and its typed client:
// a job taken only while its computer is connected, for a repository its person offered, and only when
// githostd said it can run one; pushed down its socket at once, and never queued, so a computer offline
// or lost never holds one; and its list of repositories changed by its person alone, never an agent.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Principal, Sub } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as LinkActor from "../src/runner-queue/link/link-actor.ts";
import type * as Ctx from "../src/runner-queue/runner-queue-context.ts";
import * as RunnerQueueClient from "../src/runner-queue/runner-queue-client.ts";
import type { RunnerQueueDomain } from "../src/runner-queue/runner-queue-domain.ts";
import * as RunnerQueue from "../src/runner-queue/runner-queue.ts";
import { ACCOUNTS } from "./fixtures/fixture.ts";
import { TEST_KEYS } from "./keys.ts";
import { testSeal } from "./seal.ts";

const A = ACCOUNTS;
const OBJECT = "rwf1";
const REF = { runnerId: "wf1" };
const REPO = { repoId: 501, fullName: "mona/app" };

/** Ports that answer and record nothing: no test here reaches outside the queue but for an org's owners. */
function ports(orgOwners: readonly number[] = []): Ctx.Ports {
  return {
    machine: async () => new Response(null, { status: 404 }),
    forget: async () => ({ ran: undefined }),
    left: async () => new Response(null, { status: 404 }),
    dropLeft: async () => new Response(null, { status: 204 }),
    idle: async () => true,
    boot: async () => ({ kind: "up", error: null }),
    sendMoves: async () => {},
    sendBacks: async () => {},
    sendDisk: async () => {},
    sendMachine: async () => {},
    sendLink: async () => {},
    sendAnswer: async () => {},
    keyThere: async () => {},
    sendSaid: async () => {},
    tellName: async () => {},
    sendHelds: async () => {},
    sendStands: async () => {},
    orgOwners: async (_orgId, ids) =>
      ids.filter((id) => orgOwners.includes(id)),
    askPlace: async () => undefined,
    admitMinutes: async () => null,
    chargeMinutes: async () => {},
  };
}

async function inside<T>(
  f: (instance: RunnerQueueDomain, state: DurableObjectState) => T | Promise<T>,
): Promise<T> {
  return await runInDurableObject(
    env.RunnerQueueDomain.getByName(OBJECT),
    async (instance: RunnerQueueDomain, state: DurableObjectState) =>
      f(instance, state),
  );
}

async function fresh(orgOwners: readonly number[] = []): Promise<void> {
  await inside(async (instance, state) => {
    await state.storage.deleteAll();
    // Marked gone, or its close could be heard in a later test (runner-queue-domain.test.ts fresh).
    for (const ws of state.getWebSockets())
      try {
        ws.serializeAttachment({
          ...Object(ws.deserializeAttachment()),
          gone: true,
        });
        ws.close(1000, "test over");
      } catch {
        // Closing already.
      }
    instance.context = undefined;
    instance.schema.forget();
    instance.ports = ports(orgOwners);
    instance.askedAt = undefined;
  });
}

/** A fine-grained token's limits, however wide: what tells it from a full credential. */
const FINE: Principal["token"] = {
  id: "t-fine",
  scopes: { administration: "write" },
  repos: "all",
  refs: null,
  paths: null,
  expiresAt: null,
  agentsOrg: null,
};

const person = (id: number, token: Principal["token"] = null): Principal => ({
  kind: "user",
  id,
  login: "u" + String(id),
  owner: null,
  chain: [],
  token,
  credential: { kind: "signed-in" },
  session: null,
  grantVersion: null,
});

const agentOf = (owner: number): Principal => ({
  kind: "agent",
  id: A.agent,
  login: "mona-agent",
  owner,
  chain: [],
  token: null,
  credential: { kind: "token", id: "t-agent", expiresAt: null },
  session: null,
  grantVersion: 1,
});

const sealOf = (sub: Sub, iss: "auth" | "repo" = "auth"): Promise<string> =>
  testSeal({
    iss,
    key: iss === "repo" ? TEST_KEYS.repoPrivate : TEST_KEYS.authPrivate,
    sub,
  });

const as = async (sub: Sub): Promise<RunnerQueue.DomainAccess> => ({
  RunnerQueueDomain: env.RunnerQueueDomain,
  token: await sealOf(sub),
});

/** repo's CI pump, as it asks a computer to take a job. */
const dispatch = async (): Promise<RunnerQueue.DomainAccess> => ({
  RunnerQueueDomain: env.RunnerQueueDomain,
  token: await sealOf(
    { kind: "service", purpose: "dispatch", anonymous: true },
    "repo",
  ),
});

const runnerSub = (owner: number): Sub => ({
  kind: "runner",
  runner: REF.runnerId,
  owner,
  queues: [],
});

/** The computer, as its person adds it: a person's, or the organization's. */
async function register(owner: "person" | "org" = "person"): Promise<void> {
  const res = await env.RunnerQueueDomain.getByName(OBJECT).fetch(
    "https://queue.local/",
    {
      method: "POST",
      headers: {
        Authorization:
          "Bearer " +
          (await sealOf({
            kind: "service",
            purpose: "runner-joined",
            for: A[owner],
          })),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...REF,
        ownerId: A[owner],
        ownerType: owner === "org" ? "Organization" : "User",
        name: "studio",
        kind: "local",
        capacity: 2,
      }),
    },
  );
  expect(res.status).toBe(201);
  await res.body?.cancel();
}

/** githostd's report: what it is, and what it says of workflow jobs. */
async function report(
  workflows: RunnerQueue.ReportWorkflows | undefined,
  owner: number = A.person,
): Promise<void> {
  await RunnerQueueClient.report(await as(runnerSub(owner)), REF, {
    sessions: [],
    folders: [],
    budgets: true,
    platform: { os: "macos", arch: "arm64" },
    ...(workflows === undefined ? {} : { workflows }),
  });
}

const TAKES: RunnerQueue.ReportWorkflows = {
  refused: null,
};

const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 50));

/** The computer's socket, as githostd holds it, with each frame it's sent. */
async function connect(owner: number = A.person): Promise<{
  readonly ws: WebSocket;
  readonly frames: RunnerQueue.ChannelFrame[];
}> {
  const res = await env.RunnerQueueDomain.getByName(OBJECT).fetch(
    "https://queue.local/socket",
    {
      headers: {
        Authorization: "Bearer " + (await sealOf(runnerSub(owner))),
        Upgrade: "websocket",
      },
    },
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (ws === null) throw new Error("no socket");
  const frames: RunnerQueue.ChannelFrame[] = [];
  ws.addEventListener("message", (e) => {
    const frame: unknown = JSON.parse(
      typeof e.data === "string" ? e.data : "null",
    );
    if (Reflect.get(Object(frame), "kind") === "job")
      frames.push({
        kind: "job",
        job: Reflect.get(Object(frame), "job") as RunnerQueue.Job,
      });
    if (Reflect.get(Object(frame), "kind") === "report")
      frames.push({ kind: "report" });
  });
  ws.accept();
  await settle();
  open.push(ws);
  return { ws, frames };
}

const open: WebSocket[] = [];
afterEach(async () => {
  for (const ws of open.splice(0))
    try {
      ws.close(1000, "shutdown");
    } catch {
      // Closed already.
    }
  await settle();
});

const enqueue = async (jobId = 7): Promise<RunnerQueue.WorkflowEnqueued> =>
  RunnerQueueClient.enqueueWorkflow(await dispatch(), REF, {
    repoId: REPO.repoId,
    jobId,
    repo: REPO.fullName,
  });

/** The workflow jobs the queue holds, as stored. */
const workflowJobs = (): Promise<
  { readonly state: string; readonly result: string | null }[]
> =>
  inside((_i, state) =>
    state.storage.sql
      .exec<{ state: string; result: string | null }>(
        "SELECT state, result FROM jobs WHERE kind = 'workflow' ORDER BY seq",
      )
      .toArray(),
  );

describe("a workflow job at a computer's queue (githost#463)", () => {
  beforeEach(async () => {
    await fresh();
    await register();
  });

  it("is taken while the computer is connected and pushed down its socket at once", async () => {
    await report(TAKES);
    const owner = await as(person(A.person));
    await RunnerQueueClient.offerWorkflows(owner, REF, REPO);
    const { frames } = await connect();
    expect(await enqueue()).toEqual({ kind: "taken" });
    await settle();
    expect(frames).toHaveLength(1);
    const job = frames[0]?.kind === "job" ? frames[0].job : undefined;
    expect(job).toMatchObject({
      kind: "workflow",
      agent: { login: "" },
      session: "501/7",
      workflow: {
        repo_id: "501",
        job_id: 7,
        repo: "mona/app",
      },
    });
    // Held for the hours a job may run, not a session's lease.
    expect((job?.lease_until ?? 0) - Date.now()).toBeGreaterThan(6 * 3_600_000);
    // The same job asked again while it's held: taken, and nothing new pushed or stored.
    expect(await enqueue()).toEqual({ kind: "taken" });
    await settle();
    expect(frames).toHaveLength(1);
    expect(await workflowJobs()).toEqual([{ state: "leased", result: null }]);
    // githostd answers it as any job; no session moves.
    const id = job?.id ?? "";
    const acked = await RunnerQueueClient.ack(
      await as(runnerSub(A.person)),
      REF,
      id,
      {
        ok: true,
      },
    );
    expect(acked.job).toMatchObject({ kind: "workflow", state: "done" });
    const view = await RunnerQueueClient.view(owner, REF);
    expect(view.sessions).toEqual([]);
  });

  it("is offline when no socket is open, and nothing is queued", async () => {
    await report(TAKES);
    await RunnerQueueClient.offerWorkflows(
      await as(person(A.person)),
      REF,
      REPO,
    );
    expect(await enqueue()).toEqual({ kind: "offline" });
    expect(await workflowJobs()).toEqual([]);
    // Connecting later hands it nothing: it never waited.
    const { frames } = await connect();
    expect(frames).toEqual([]);
  });

  it("is not offered for a repository that isn't on the list, removed, or with no queue at all", async () => {
    await report(TAKES);
    const { frames } = await connect();
    expect(await enqueue()).toEqual({ kind: "not-offered" });
    await settle();
    expect(frames).toEqual([]);
    expect(await workflowJobs()).toEqual([]);
    // Offered, then taken off: refused again.
    const owner = await as(person(A.person));
    await RunnerQueueClient.offerWorkflows(owner, REF, REPO);
    await RunnerQueueClient.withdrawWorkflows(owner, REF, REPO.repoId);
    expect(await enqueue()).toEqual({ kind: "not-offered" });
    // A removed computer refuses everything, its list or not.
    await RunnerQueueClient.offerWorkflows(owner, REF, REPO);
    await RunnerQueueClient.revoke(owner, REF);
    expect(await enqueue()).toEqual({ kind: "not-offered" });
    // A computer whose queue was never made.
    expect(
      await RunnerQueueClient.enqueueWorkflow(
        await dispatch(),
        { runnerId: "nobody" },
        {
          repoId: REPO.repoId,
          jobId: 1,
          repo: REPO.fullName,
        },
      ),
    ).toEqual({ kind: "not-offered" });
  });

  it("is refused, in githostd's words, when it can't run jobs, or when it never said", async () => {
    const owner = await as(person(A.person));
    await RunnerQueueClient.offerWorkflows(owner, REF, REPO);
    await connect();
    await report(undefined);
    expect(await enqueue()).toEqual({
      kind: "refused",
      why: RunnerQueue.WORKFLOWS_UNSAID,
    });
    await report({ refused: "it can't here" });
    expect(await enqueue()).toEqual({
      kind: "refused",
      why: "it can't here",
    });
    expect(await workflowJobs()).toEqual([]);
    expect(await RunnerQueueClient.workflowsOf(owner, REF)).toEqual({
      name: "studio",
      os: "macos",
      arch: "arm64",
      refused: "it can't here",
      repos: [
        expect.objectContaining({
          repoId: 501,
          fullName: "mona/app",
          offeredBy: A.person,
        }),
      ],
    });
  });

  it("is dropped, not requeued, when its computer is lost, so a computer that comes back isn't handed it", async () => {
    await report(TAKES);
    await RunnerQueueClient.offerWorkflows(
      await as(person(A.person)),
      REF,
      REPO,
    );
    const first = await connect();
    expect(await enqueue()).toEqual({ kind: "taken" });
    first.ws.close(4000, "network changed");
    await settle();
    // Past the grace: link/lost runs.
    await inside(async (instance, state) => {
      const ago = LinkActor.GRACE_MS + 1_000;
      state.storage.sql.exec("UPDATE runner SET left_at = left_at - ?", ago);
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = 0, payload = json_set(payload, '$.leftAt', json_extract(payload, '$.leftAt') - ?) WHERE type = 'link/lost'",
        ago,
      );
      await state.storage.deleteAlarm();
      instance.context = undefined;
      await instance.alarm();
    });
    const jobs = await workflowJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.state).toBe("done");
    expect(JSON.parse(jobs[0]?.result ?? "null")).toEqual({
      ok: false,
      error: "its computer went offline",
    });
    const again = await connect();
    expect(again.frames).toEqual([]);
  });

  it("is handed again to a socket that comes back within the grace, keeping its hold", async () => {
    await report(TAKES);
    await RunnerQueueClient.offerWorkflows(
      await as(person(A.person)),
      REF,
      REPO,
    );
    const first = await connect();
    expect(await enqueue()).toEqual({ kind: "taken" });
    await settle();
    const held =
      first.frames[0]?.kind === "job" ? first.frames[0].job.lease_until : 0;
    first.ws.close(4000, "network changed");
    await settle();
    const second = await connect();
    expect(second.frames).toMatchObject([
      { kind: "job", job: { kind: "workflow", lease_until: held } },
    ]);
  });

  it("asks githostd for a report as a repository is taken off, whose answer names its jobs to stop", async () => {
    const owner = await as(person(A.person));
    const kept = { repoId: 502, fullName: "mona/kept" };
    await report(TAKES);
    await RunnerQueueClient.offerWorkflows(owner, REF, REPO);
    await RunnerQueueClient.offerWorkflows(owner, REF, kept);
    const { frames } = await connect();
    const running = {
      sessions: [],
      folders: [],
      budgets: true,
      workflows: { refused: null, running: ["501/7", "502/8"] },
    };
    const runner = await as(runnerSub(A.person));
    expect(await RunnerQueueClient.report(runner, REF, running)).toEqual({
      stop: [],
      unknown: [],
    });
    // Nothing here asks the repository: its person needs no role there to stop its jobs.
    await RunnerQueueClient.withdrawWorkflows(owner, REF, REPO.repoId);
    await settle();
    expect(frames).toEqual([{ kind: "report" }]);
    expect(await RunnerQueueClient.report(runner, REF, running)).toEqual({
      stop: [],
      unknown: [],
      stop_workflows: ["501/7"],
    });
  });

  it("asks for nothing else on repo's dispatch seal, and only that seal asks for one", async () => {
    await report(TAKES);
    await RunnerQueueClient.offerWorkflows(
      await as(person(A.person)),
      REF,
      REPO,
    );
    await connect();
    // The computer's person can't send a workflow job to it.
    await expect(
      RunnerQueueClient.enqueueWorkflow(await as(person(A.person)), REF, {
        repoId: REPO.repoId,
        jobId: 1,
        repo: REPO.fullName,
      }),
    ).resolves.toEqual({ kind: "not-offered" });
    // Nor does dispatch start an agent's session.
    await expect(
      RunnerQueueClient.enqueue(await dispatch(), REF, {
        spec: {
          kind: "start",
          agent: { login: "a", name: "a", email: "a@x.test", budget: false },
          session: "s-1",
        },
        agentId: A.agent,
        ownerId: A.person,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await workflowJobs()).toEqual([]);
    expect(
      await inside(
        (_i, state) =>
          state.storage.sql.exec("SELECT count(*) AS n FROM jobs").one()["n"],
      ),
    ).toBe(0);
  });
});

describe("who offers a computer for workflows (githost#463)", () => {
  it("is its person on a full credential: an agent is refused, even its own, and so is a fine-grained token", async () => {
    await fresh();
    await register();
    await expect(
      RunnerQueueClient.offerWorkflows(await as(agentOf(A.person)), REF, REPO),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      RunnerQueueClient.offerWorkflows(
        await as(person(A.person, FINE)),
        REF,
        REPO,
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      RunnerQueueClient.offerWorkflows(await as(person(A.stranger)), REF, REPO),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      RunnerQueueClient.withdrawWorkflows(
        await as(agentOf(A.person)),
        REF,
        REPO.repoId,
      ),
    ).rejects.toMatchObject({ status: 404 });
    const owner = await as(person(A.person));
    expect((await RunnerQueueClient.workflowsOf(owner, REF)).repos).toEqual([]);
    const offered = await RunnerQueueClient.offerWorkflows(owner, REF, {
      ...REPO,
    });
    expect(offered).toMatchObject({
      repoId: 501,
      offeredBy: A.person,
    });
  });

  it("is an owner of the organization, for an organization's computer", async () => {
    await fresh([A.person]);
    await register("org");
    await expect(
      RunnerQueueClient.offerWorkflows(await as(person(A.member)), REF, REPO),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      RunnerQueueClient.offerWorkflows(await as(person(A.person)), REF, REPO),
    ).resolves.toMatchObject({ repoId: 501 });
  });

  it("goes by the name its owner gives it, and tells each repository it's offered to", async () => {
    await fresh();
    await register();
    const owner = await as(person(A.person));
    await RunnerQueueClient.offerWorkflows(owner, REF, REPO);
    await RunnerQueueClient.offerWorkflows(owner, REF, {
      repoId: 502,
      fullName: "mona/lib",
    });
    const told: unknown[] = [];
    let down = true;
    await inside((instance) => {
      instance.ports = {
        ...ports(),
        tellName: async (repoId, computer) => {
          // As one still on the last release answers, which has no such route.
          if (repoId === 502 && down)
            throw new HttpError({
              status: 404,
              type: "not_found",
              message: "Not Found",
            });
          told.push([repoId, computer]);
        },
      };
      // Its next call takes them up.
      instance.context = undefined;
    });
    const auth = async (who: number): Promise<RunnerQueue.DomainAccess> => ({
      RunnerQueueDomain: env.RunnerQueueDomain,
      token: await sealOf({
        kind: "service",
        purpose: "runner-renamed",
        for: who,
      }),
    });
    await expect(
      RunnerQueueClient.rename(await auth(A.stranger), REF, "Mine"),
    ).rejects.toMatchObject({ status: 404 });
    await RunnerQueueClient.rename(await auth(A.person), REF, "Studio");
    expect((await RunnerQueueClient.workflowsOf(owner, REF)).name).toBe(
      "Studio",
    );
    await inside(async (instance) => {
      await instance.alarm();
    });
    const is = { runnerId: "wf1", ownerId: A.person, name: "Studio" };
    expect(told).toEqual([[501, is]]);
    // The one that couldn't be told is tried again.
    down = false;
    await inside((_instance, state) => {
      state.storage.sql.exec(
        "UPDATE actor_queue SET scheduled = ? WHERE type = 'workflows/name'",
        Date.now() - 1,
      );
    });
    await inside(async (instance) => {
      await instance.alarm();
    });
    expect(told).toEqual([
      [501, is],
      [502, is],
    ]);
  });

  it("takes at most 50 repositories", async () => {
    await fresh();
    await register();
    const owner = await as(person(A.person));
    for (let i = 1; i <= RunnerQueue.MAX_WORKFLOW_REPOS; i++)
      await RunnerQueueClient.offerWorkflows(owner, REF, {
        repoId: 1000 + i,
        fullName: "mona/r" + String(i),
      });
    await expect(
      RunnerQueueClient.offerWorkflows(owner, REF, REPO),
    ).rejects.toMatchObject({ status: 409, type: "workflows-full" });
    // One already on the list may still change.
    await expect(
      RunnerQueueClient.offerWorkflows(owner, REF, {
        repoId: 1001,
        fullName: "mona/r1",
      }),
    ).resolves.toMatchObject({ fullName: "mona/r1" });
  });
});
