// Waiting for a commit to go live, where the build that was to deploy it ends before it does (githost#1159): real runs
// over real DO SQL, the planner given.
import { describe, expect, it } from "vitest";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import type * as Inbox from "../src/inbox/inbox.ts";
import * as ReplicationOps from "../src/replication/replication-ops.ts";
import type * as Watches from "../src/watches/watches.ts";
import * as WatchesActor from "../src/watches/watches-actor.ts";
import * as WatchesLiveOps from "../src/watches/watches-live-ops.ts";
import * as WatchesOnceOps from "../src/watches/watches-once-ops.ts";
import { AGENT, OWNER as PERSON, acting } from "./fixtures/collab-world.ts";
import {
  A,
  B,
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
import { workflow } from "./fixtures/planner-fake.ts";
import { rowsIn } from "./rows-of.ts";

const production = { name: "production", deployment: true };
const JOBS = { build: {}, ship: { needs: ["build"], environment: production } };

const ended = async (
  w: World,
  key: string,
  conclusion: string,
): Promise<void> => {
  const id = (await jobsNow(w))[key]?.id ?? 0;
  const res = await says(w, id, { status: "completed", conclusion, steps: [] });
  expect(res.status).toBeLessThan(300);
  await steps(w);
};

/** What's queued, run: CI's own, then every step for whoever waits. */
const steps = async (w: World): Promise<void> => {
  await drive(w);
  await withAccess(w, async (access) => {
    const { sql } = access.context;
    for (;;) {
      const [row] = sql
        .exec<{ id: number; payload: string }>(
          "SELECT messageId AS id, payload FROM actor_queue WHERE type IN ('watches/live', 'watches/unsent') ORDER BY messageId LIMIT 1",
        )
        .toArray();
      if (row === undefined) return;
      sql.exec("DELETE FROM actor_queue WHERE messageId = ?", row.id);
      const m = JSON.parse(row.payload) as Parameters<
        typeof WatchesLiveOps.liveStep
      >[1] &
        Parameters<typeof WatchesLiveOps.unsentStep>[1] & { type: string };
      await (m.type === "watches/live"
        ? WatchesLiveOps.liveStep(access, m, Date.now())
        : WatchesLiveOps.unsentStep(access, m, Date.now()));
    }
  });
};

/** `main` at A, live on production by its workflow; then B pushed there. */
const shipped = async (): Promise<World> => {
  const w = await world();
  w.files = [workflow({ jobs: JOBS })];
  await pushed(w, "refs/heads/main", ZERO, A);
  await steps(w);
  await ended(w, "build", "success");
  await ended(w, "ship", "success");
  return w;
};

const wait = async (
  w: World,
  oid: string,
  id = "w",
  who: number = AGENT,
): Promise<Watches.OnceAnswer> =>
  await withAccess(w, async (access): Promise<Watches.OnceAnswer> => {
    const l = await WatchesLiveOps.look(
      access.context,
      `live/production/${oid}`,
    );
    return WatchesOnceOps.put(
      access,
      acting(who, "read", PERSON),
      id,
      { thing: l.thing, why: "look at the page" },
      Date.now(),
      l.seen,
    );
  });

const told = (w: World): Promise<string[]> =>
  withAccess(w, ({ context }) =>
    ReplicationOps.pending(context)
      .map((r) => JSON.parse(r.event) as { delivery?: Inbox.Delivery })
      .flatMap(({ delivery }) =>
        delivery?.reason === "watch_done"
          ? [
              (
                JSON.parse(delivery.state?.now["done"] ?? "{}") as {
                  what: string;
                }
              ).what,
            ]
          : [],
      ),
  );

describe("a wait for a commit to go live, whose build ends before it deploys", () => {
  it("is told when the build fails, and that the newest one did when it asks after", async () => {
    const w = await shipped();
    await pushed(w, "refs/heads/main", A, B);
    await steps(w);
    await wait(w, B);
    const { runId } = await runNow(w);
    await ended(w, "build", "failure");
    expect(await told(w)).toEqual([
      `not live: build ${String(runId)} has it, and ended before it deployed to production: failure`,
    ]);
    expect(await wait(w, B)).toMatchObject({
      waitsFor: expect.stringContaining(
        `the newest build that deploys there, ${String(runId)}, ended before it did`,
      ) as unknown,
    });
    // Run again, and it goes out.
    await withAccess(w, (a) =>
      CiControlOps.rerun(a, ownerAnswer, runId, { kind: "failed" }, Date.now()),
    );
    await steps(w);
    await ended(w, "build", "success");
    await ended(w, "ship", "success");
    expect((await told(w)).at(-1)).toBe("live on production");
  });

  it("is told when somebody cancels the build", async () => {
    const w = await shipped();
    await pushed(w, "refs/heads/main", A, B);
    await steps(w);
    await wait(w, B);
    const { runId } = await runNow(w);
    await withAccess(w, (a) => CiControlOps.cancel(a, runId, Date.now(), null));
    await steps(w);
    if ((await runNow(w)).status !== "completed")
      await ended(w, "build", "cancelled");
    expect(await told(w)).toEqual([
      `not live: build ${String(runId)} has it, and ended before it deployed to production: canceled`,
    ]);
  });

  it("is told once, by the deployment, when that's what fails", async () => {
    const w = await shipped();
    await pushed(w, "refs/heads/main", A, B);
    await steps(w);
    await wait(w, B);
    await ended(w, "build", "success");
    await wait(w, B, "w2");
    await ended(w, "ship", "failure");
    expect(await told(w)).toEqual([
      "not live: the deployment to production that has it failed",
      "not live: the deployment to production that has it failed",
    ]);
  });

  it("isn't told while a newer build may still put it out", async () => {
    const w = await shipped();
    await pushed(w, "refs/heads/main", A, B);
    await steps(w);
    await wait(w, B);
    const { runId } = await runNow(w);
    await pushed(w, "refs/heads/main", B, "3".repeat(40));
    await steps(w);
    expect((await runNow(w)).runId).toBeGreaterThan(runId);
    await withAccess(w, (a) => CiControlOps.cancel(a, runId, Date.now(), null));
    await steps(w);
    expect(await told(w)).toEqual([]);
  });

  it("isn't told of a build on another branch", async () => {
    const w = await shipped();
    await pushed(w, "refs/heads/topic", ZERO, B);
    await steps(w);
    await wait(w, B);
    await ended(w, "build", "failure");
    expect(await told(w)).toEqual([]);
  });

  it("tells a page within its rows, whatever else its workflow ran", async () => {
    const w = await shipped();
    await pushed(w, "refs/heads/main", A, B);
    await steps(w);
    for (let i = 0; i < 60; i++) await wait(w, B, "w", 4000 + i);
    const { runId } = await runNow(w);
    // Its build failed: only its step is left to run. A long history adds at most two reads of 50 runs.
    await withAccess(w, ({ context: { sql } }) => {
      sql.exec(
        "UPDATE ci_runs SET status = 'completed', conclusion = 'failure' WHERE run_id = ?",
        runId,
      );
    });
    const rows = await withAccess(w, async (access) =>
      rowsIn(access.context.sql, () =>
        WatchesLiveOps.unsentStep(access, { runId, after: "" }, Date.now()),
      ),
    );
    expect(await told(w)).toHaveLength(WatchesOnceOps.TELL_PAGE);
    const most = WatchesActor.policies["watches/unsent"].rows;
    expect(rows.read).toBeLessThanOrEqual((most?.read ?? 0) - 100);
    expect(rows.written).toBeLessThanOrEqual(most?.written ?? 0);
  });
});
