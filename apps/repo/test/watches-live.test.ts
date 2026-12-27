// Waiting for a commit to go out (watches-live-ops.ts, githost#1138) over real DO SQL, the engine's comparison given.
import { describe, expect, it } from "vitest";
import { addStatus } from "../src/deployments/deployments-status-ops.ts";
import type * as Deployments from "../src/deployments/deployments.ts";
import * as DeploymentsSql from "../src/deployments/deployments-sql.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import type * as Repo from "../src/repo/repo.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import type * as Watches from "../src/watches/watches.ts";
import * as WatchesLiveOps from "../src/watches/watches-live-ops.ts";
import * as WatchesOnceOps from "../src/watches/watches-once-ops.ts";
import {
  AGENT,
  OTHER,
  OWNER,
  T0,
  acting,
  queued,
  withCollab,
} from "./fixtures/collab-world.ts";

const MINE = "a".repeat(40);
const LATER = "b".repeat(40);
const EARLIER = "c".repeat(40);
const PARTED = "d".repeat(40);

/** The world with an engine that knows these four: LATER has MINE, EARLIER is before it, PARTED is on its own. */
const withEngine = async (
  fn: (
    access: Repo.ContextAccess,
    asked: string[],
    away: { now: boolean },
  ) => Promise<void>,
): Promise<void> => {
  await withCollab(async (access) => {
    const asked: string[] = [];
    const away = { now: false };
    const { context } = access;
    const engine: Repo.Context["ports"]["engine"] = {
      ...context.ports.engine,
      code: (_grant, _action, body) => {
        if (away.now)
          return Promise.resolve({
            ok: false,
            status: 503,
            message: "away",
          } as never);
        const { base, head } = body as { base: string; head: string };
        asked.push(base[0] + ".." + head[0]);
        const mergeBase =
          head === LATER ? base : head === EARLIER ? EARLIER : "e".repeat(40);
        return Promise.resolve({ ok: true, value: { mergeBase } } as never);
      },
    };
    await fn(
      {
        ...access,
        context: { ...context, ports: { ...context.ports, engine } },
      },
      asked,
      away,
    );
  });
};

function deploy(
  access: Repo.ContextAccess,
  sha: string,
  state: Deployments.State,
  environment = "production",
  site = "",
): number {
  const { sql, entity } = access.context;
  DeploymentsSql.ensureEnvironment(sql, entity.repoId, environment, T0);
  const { deploymentId } = DeploymentsSql.insertDeployment(sql, {
    repoId: entity.repoId,
    sha,
    ref: "main",
    task: "deploy",
    payload: {},
    environment,
    description: "",
    creatorId: OTHER,
    creatorOwnerId: null,
    transient: false,
    production: environment === "production",
    createdAt: T0,
  });
  say(access, deploymentId, state, environment, site);
  return deploymentId;
}

function say(
  access: Repo.ContextAccess,
  deploymentId: number,
  state: Deployments.State,
  environment = "production",
  site = "",
): void {
  const { sql, entity } = access.context;
  addStatus(
    sql,
    entity.repoId,
    deploymentId,
    {
      state,
      description: "",
      environment,
      targetUrl: "",
      logUrl: "",
      environmentUrl: site,
      byJob: false,
      autoInactive: true,
    },
    { accountId: OTHER, ownerId: null },
    T0,
  );
}

const me = acting(AGENT, "read", OWNER);

async function wait(
  access: Repo.ContextAccess,
  thing: Watches.Thing = `live//${MINE}`,
  id = "w",
): Promise<Watches.OnceAnswer> {
  const l = await WatchesLiveOps.look(access.context, thing);
  return WatchesOnceOps.put(
    access,
    me,
    id,
    { thing: l.thing, why: "look at the page" },
    T0,
    l.seen,
  );
}

/** Every watches/live step queued, and those it queues, run. */
async function run(access: Repo.ContextAccess): Promise<number> {
  const { sql } = access.context;
  let steps = 0;
  for (;;) {
    const rows = sql
      .exec<{ id: number; payload: string }>(
        "SELECT messageId AS id, payload FROM actor_queue WHERE type = 'watches/live' ORDER BY messageId LIMIT 1",
      )
      .toArray();
    const [row] = rows;
    if (row === undefined) return steps;
    sql.exec("DELETE FROM actor_queue WHERE messageId = ?", row.id);
    await WatchesLiveOps.liveStep(
      access,
      JSON.parse(row.payload) as Parameters<typeof WatchesLiveOps.liveStep>[1],
      T0 + 1,
    );
    steps++;
  }
}

const told = (access: Repo.ContextAccess): unknown[] =>
  ReplicationOps.pending(access.context)
    .map((r) => JSON.parse(r.event) as { delivery?: Inbox.Delivery })
    .flatMap(({ delivery }) =>
      delivery?.reason === "watch_done"
        ? [
            {
              title: delivery.subject.title,
              ...(JSON.parse(delivery.state?.now["done"] ?? "{}") as object),
            },
          ]
        : [],
    );

describe("a wait for a commit to go live", () => {
  it("is told by the deployment that has it, and by none before or beside it", async () => {
    await withEngine(async (access) => {
      deploy(access, EARLIER, "success");
      expect(await wait(access)).toMatchObject({
        waitsFor: "a deployment to production that has aaaaaaa",
      });
      deploy(access, PARTED, "success");
      deploy(access, LATER, "success", "staging");
      await run(access);
      expect(told(access)).toEqual([]);
      deploy(access, LATER, "success");
      await run(access);
      await run(access);
      expect(told(access)).toEqual([
        {
          title: "aaaaaaa on production",
          what: "live on production",
          how: "deployed",
          askedAt: T0,
          why: "look at the page",
          site: "",
        },
      ]);
    });
  });

  it("is told when the deployment that has it fails, and answers at once when it's live already", async () => {
    await withEngine(async (access) => {
      deploy(access, EARLIER, "success");
      await wait(access);
      deploy(access, EARLIER, "failure");
      await run(access);
      expect(told(access)).toEqual([]);
      deploy(access, LATER, "failure");
      await run(access);
      expect(told(access)).toMatchObject([
        {
          what: "not live: the deployment to production that has it failed",
        },
      ]);
      expect(await wait(access)).toMatchObject({
        waitsFor: expect.stringContaining("newest one there failed") as unknown,
      });
      const site = "https://bread.example/";
      deploy(access, LATER, "success", "production", site);
      expect(await wait(access, undefined, "w2")).toMatchObject({
        done: { what: "live on production", by: { accountId: OTHER }, site },
      });
    });
  });

  it("is refused where nothing was ever deployed, saying what to do instead", async () => {
    await withEngine(async (access) => {
      await expect(wait(access)).rejects.toMatchObject({
        status: 422,
        message: expect.stringContaining("Tell your person") as unknown,
      });
      deploy(access, LATER, "success", "staging");
      await expect(wait(access)).rejects.toMatchObject({ status: 422 });
      expect(await wait(access, `live/staging/${MINE}`)).toMatchObject({
        done: { what: "live on staging" },
      });
    });
  });

  it("is told of one that went out while it was being asked", async () => {
    await withEngine(async (access) => {
      deploy(access, EARLIER, "success");
      const l = await WatchesLiveOps.look(access.context, `live//${MINE}`);
      deploy(access, LATER, "success");
      WatchesOnceOps.put(
        access,
        me,
        "w",
        { thing: l.thing, why: "look" },
        T0,
        l.seen,
      );
      await run(access);
      expect(told(access)).toMatchObject([{ what: "live on production" }]);
    });
  });

  it("says nothing of a deployment that another has replaced by the time it's judged", async () => {
    await withEngine(async (access) => {
      const old = deploy(access, LATER, "success");
      deploy(access, PARTED, "success");
      await wait(access);
      // Said again of the old one, which isn't what's there.
      say(access, old, "success");
      await run(access);
      expect(told(access)).toEqual([]);
      // Out, and taken back before its step ran.
      deploy(access, LATER, "success");
      deploy(access, PARTED, "success");
      await run(access);
      expect(told(access)).toEqual([]);
      // Failed, and put right before its step ran.
      deploy(access, LATER, "failure");
      deploy(access, LATER, "success");
      await run(access);
      expect(told(access)).toMatchObject([{ what: "live on production" }]);
    });
  });

  it("is found whatever capitals the environment was asked in", async () => {
    await withEngine(async (access) => {
      deploy(access, EARLIER, "success");
      await wait(access, `live/PRODUCTION/${MINE}`);
      deploy(access, LATER, "success");
      await run(access);
      expect(told(access)).toMatchObject([{ what: "live on production" }]);
    });
  });

  it("is judged from the queue where the engine was away as it was asked", async () => {
    await withEngine(async (access, _asked, away) => {
      deploy(access, LATER, "success");
      away.now = true;
      expect(await wait(access)).toHaveProperty("waitsFor");
      await expect(run(access)).rejects.toThrow("compare");
      away.now = false;
      expect(await wait(access, undefined, "w2")).toHaveProperty("done");
      const { deploymentId = 0 } =
        DeploymentsSql.standing(access.context.sql, "production") ?? {};
      await WatchesLiveOps.liveStep(
        access,
        { environment: "production", deploymentId, failed: false, after: "" },
        T0 + 1,
      );
      expect(told(access)).toMatchObject([{ what: "live on production" }]);
    });
  });

  it("asks the engine once a commit, one a step, and nothing where nobody waits", async () => {
    await withEngine(async (access, asked) => {
      deploy(access, EARLIER, "success");
      expect(queued(access).filter((q) => q.type === "watches/live")).toEqual(
        [],
      );
      const commits = ["1", "2", "3"].map((c) => c.repeat(40));
      for (const c of commits)
        for (const n of ["x", "y"])
          await wait(access, `live/production/${c}`, n + c[0]);
      asked.length = 0;
      deploy(access, LATER, "success");
      expect(await run(access)).toBe(3);
      expect(asked).toEqual(["1..b", "2..b", "3..b"]);
      expect(told(access)).toHaveLength(6);
    });
  });
});
