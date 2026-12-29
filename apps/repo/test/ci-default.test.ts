// The default branch's events: schedules, `issues` and `issue_comment` start the workflows of the
// default branch's last commit (ci-default-ops.ts), each as one dispatch naming the workflows it
// starts, which ci/dispatch plans with only those and the event's body; and a workflow can be
// disabled. Its files are real YAML, which ci-triggers.ts reads and the fake planner reads too.
import * as ActsSql from "../src/acts/acts-sql.ts";
import { actBy, actOf, byOf } from "./fixtures/acts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { reads } from "@githost/directory/d1";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { AGENT_IDS, JOB_ID } from "@githost/directory/read";
import type * as Plan from "@githost/engine/plan";
import { describe, expect, it } from "vitest";
import * as CiActor from "../src/ci/ci-actor.ts";
import runIssue from "../migrations/ci/0042-run-issue.sql";
import * as CiControlOps from "../src/ci/ci-control-ops.ts";
import * as CiJobNames from "../src/ci/ci-job-names.ts";
import * as CiDefaultOps from "../src/ci/ci-default-ops.ts";
import type * as Dispatch from "../src/ci/ci-dispatch.ts";
import * as CiPlansSql from "../src/ci/ci-plans-sql.ts";
import * as CiRunsSql from "../src/ci/ci-runs-sql.ts";
import * as CiSecretsOps from "../src/ci/ci-secrets-ops.ts";
import * as CiTargetOps from "../src/ci/ci-target-ops.ts";
import type * as Events from "../src/events/events.ts";
import * as RecordEvent from "../src/events/record.ts";
import * as IssuesDelete from "../src/issues/issues-delete.ts";
import * as IssuesOps from "../src/issues/issues-ops.ts";
import * as IssuesSql from "../src/issues/issues-sql.ts";
import type * as Issues from "../src/issues/issues.ts";
import * as PullsSql from "../src/pulls/pulls-sql.ts";
import type { Answer as CanAnswer } from "../src/repo/can.ts";
import { pathGate } from "../src/repo/path-gate.ts";
import type { RepoDomain } from "../src/repo/repo-domain.ts";
import type * as Repo from "../src/repo/repo.ts";
import {
  A,
  B,
  OWNER,
  type World,
  drive,
  person,
  pushed,
  rows,
  step,
  withAccess,
  world,
} from "./fixtures/ci-world.ts";
import { workflow } from "./fixtures/planner-fake.ts";
import { recorded } from "../src/repo/acting.ts";
import { rowsOf } from "./rows-of.ts";

const NIGHTLY = ".github/workflows/nightly.yml";
const TRIAGE = ".github/workflows/triage.yml";
const C = "c".repeat(40);

const nightly = (cron: string) =>
  "name: Nightly\non:\n  schedule:\n    - cron: '" + cron + "'\n";
const at = (iso: string): number => Date.parse(iso);
const byText = (x: string, y: string): number => x.localeCompare(y);
const who = (accountId: number): Repo.Actor => ({ accountId, ownerId: null });

/** can()'s answer for the owner writing: what run control is asked with. */
const ownerAnswer: CanAnswer = {
  role: "admin",
  inside: true,
  subject: {
    accountId: OWNER,
    ownerId: null,
    login: null,
    kind: "user",
    chain: [],
    app: null,
    via: null,
    viaApp: null,
  },
  pushes: true,
  withheld: [],
  lacks: [],
  through: null,
  byOrg: false,
  bypass: null,
  past: [],
  skipped: [],
  act: actOf(OWNER, null, { role: "admin" }),
  teams: [],
  on: () => null,
  refs: [],
  paths: pathGate([]),
};

/** A world whose default branch is at `A`, with `files`. */
async function withFiles(
  files: readonly { path: string; content: string }[],
): Promise<World> {
  const w = await world();
  w.files = files;
  await moveMain(w, A);
  return w;
}

/** `ref` at `oid` by `by`, and its line in the log, with no event. */
const setRef = (w: World, ref: string, oid: string, by: Repo.Actor | null) =>
  withAccess(w, (a) => {
    writeRef(a.context, ref, oid, by);
  });

function writeRef(
  { sql }: Repo.Context,
  ref: string,
  oid: string,
  by: Repo.Actor | null,
): void {
  sql.exec(
    "INSERT INTO refs (name, oid, peeled) VALUES (?, ?, NULL) ON CONFLICT (name) DO UPDATE SET oid = excluded.oid",
    ref,
    oid,
  );
  sql.exec(
    "INSERT INTO ref_log (ref, old, new, agent_id, agent_owner_id, act, at) VALUES (?, ?, ?, ?, ?, ?, 1)",
    ref,
    A,
    oid,
    by?.accountId ?? null,
    by?.ownerId ?? null,
    ActsSql.put(sql, actBy(by)),
  );
}

/** The default branch moved to `oid` by `by`, as a push does. */
async function moveMain(
  w: World,
  oid: string,
  by: Repo.Actor | null = person,
): Promise<void> {
  await setRef(w, "refs/heads/main", oid, by);
  await pushed(w, "refs/heads/main", A, oid, by);
}

/** Run the queued ci/learn, ci/trigger and ci/schedule due by `now`, as the alarm would; how many. */
async function drain(w: World, now: number): Promise<number> {
  return runInDurableObject(w.stub, async (instance: RepoDomain) => {
    const context = instance.view(reads(env.directory));
    if (context === undefined) throw new Error("not constructed");
    let n = 0;
    for (; n < 100; n++) {
      const row = context.sql
        .exec<{ payload: string }>(
          "DELETE FROM actor_queue WHERE messageId = (SELECT messageId FROM actor_queue " +
            "WHERE type IN ('ci/learn', 'ci/trigger', 'ci/schedule') AND scheduled <= ? ORDER BY scheduled, messageId LIMIT 1) RETURNING payload",
          now,
        )
        .toArray()[0];
      if (row === undefined) return n;
      const m = JSON.parse(row.payload) as CiDefaultOps.Message;
      if (m.type === "ci/learn")
        await CiDefaultOps.receiveLearn(context, m, now);
      else if (m.type === "ci/trigger")
        await CiDefaultOps.receiveTrigger(context, m, now);
      else CiDefaultOps.fireDue(context, m, now);
    }
    throw new Error("the queue never ran dry");
  });
}

interface Made {
  readonly event: string;
  readonly sha: string;
  readonly ref: string;
  readonly actor: number | null;
  readonly workflows: readonly string[];
  readonly title: string | undefined;
  readonly payload: { readonly [key: string]: unknown };
}

/** The dispatches these events made. */
const made = (w: World): Promise<Made[]> =>
  withAccess(w, (a) =>
    a.context.sql
      .exec<{ body: string; actor: number | null }>(
        "SELECT body, actor_id AS actor FROM ci_dispatches ORDER BY created_at, rowid",
      )
      .toArray()
      .flatMap((r) => {
        const b = JSON.parse(r.body) as Dispatch.Body;
        return b.payload === undefined
          ? []
          : [
              {
                event: b.event,
                sha: b.sha,
                ref: b.ref,
                actor: r.actor,
                workflows: b.workflows ?? [],
                title: b.headTitle,
                payload: b.payload,
              },
            ];
      }),
  );

/** What the planner was asked to start, in order. */
const starts = (w: World): Plan.Start[] =>
  w.planned.filter((p): p is Plan.Start => "files" in p);

/** Every run, and whether the kept count of all runs agrees. */
const allRuns = (w: World) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) => {
    const sql = state.storage.sql;
    const ids = sql
      .exec<{ runId: number }>(
        "SELECT run_id AS runId FROM ci_runs ORDER BY run_id",
      )
      .toArray();
    const counted =
      sql
        .exec<{ n: number }>(
          "SELECT n FROM ci_run_counts WHERE dim = '' AND value = ''",
        )
        .toArray()[0]?.n ?? 0;
    expect(counted).toBe(ids.length);
    return ids.map((r) => CiRunsSql.selectRun(sql, w.repoId, r.runId));
  });

/** What a run's annotations say. */
const why = (w: World, runId: number) =>
  runInDurableObject(w.stub, (_i: RepoDomain, state: DurableObjectState) =>
    state.storage.sql
      .exec<{ message: string }>(
        "SELECT a.message FROM ci_annotations a JOIN ci_checks c ON c.check_id = a.check_id WHERE c.run_id = ?",
        runId,
      )
      .toArray()
      .map((r) => r.message),
  );

/** The pushes were made today, years before the schedule fires: their own runs are over by then. */
const forgetPushes = (w: World) =>
  withAccess(w, (a) =>
    a.context.sql.exec(
      "DELETE FROM ci_dispatches WHERE json_extract(body, '$.event') = 'push'",
    ),
  );

const nextRuns = (w: World) =>
  withAccess(w, (a) =>
    a.context.sql
      .exec<{ path: string; actor: number | null; next: number | null }>(
        "SELECT path, actor_id AS actor, next_at AS next FROM ci_schedules ORDER BY path, cron",
      )
      .toArray()
      .map((r) => ({
        ...r,
        next: r.next === null ? null : new Date(r.next).toISOString(),
      })),
  );

const stateOf = (w: World, path: string) =>
  withAccess(
    w,
    (a) => CiRunsSql.workflowAt(a.context.sql, w.repoId, path)?.state,
  );

const set = (w: World, path: string, enabled: boolean, now: number) =>
  withAccess(w, (a) =>
    CiControlOps.enableWorkflow(a, { workflow: path, enabled }, who(78), now),
  );

/** A new pull's event of `type`, and every dispatch but a push's there is after it, in order. */
async function pullEvents(
  w: World,
  type: Events.Type,
  payload: Events.Def["payload"],
): Promise<string[]> {
  await withAccess(w, (a) => {
    const { sql } = a.context;
    const n = IssuesSql.allocateNumber(sql, "pull", 1);
    IssuesSql.insert(sql, {
      repoId: w.repoId,
      number: n,
      title: "t",
      body: "",
      author: { accountId: 77, ownerId: null },
      isPull: true,
      authorRelation: "owner",
      act: null,
      milestone: null,
      createdAt: 1,
    });
    PullsSql.insert(sql, {
      number: n,
      head: { ref: "refs/heads/fix", oid: B, repoId: w.repoId },
      base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
      draft: false,
      maintainerCanModify: true,
      waitingOn: { kind: "reviewers", accounts: [] },
      topic: null,
      act: actOf(77),
    });
    a.context.storage.transactionSync(() =>
      RecordEvent.event(
        a.context,
        {
          type,
          actor: { accountId: 77, ownerId: null },
          subject: { kind: "pull", id: String(n) },
          payload,
        },
        Date.now(),
        byOf(a.context.sql, "writer"),
      ),
    );
  });
  const events = await withAccess(w, (a) =>
    a.context.sql
      .exec<{ body: string }>("SELECT body FROM ci_dispatches ORDER BY rowid")
      .toArray()
      .map((r) => (JSON.parse(r.body) as Dispatch.Body).event),
  );
  return events.filter((e) => e !== "push");
}

const acting = (accountId: number): Issues.Acting =>
  recorded({
    actor: { accountId, ownerId: null },
    relation: "none",
    role: "read",
    act: actOf(accountId, null, { role: "read" }),
  });

const open = (w: World, title: string, by = 77) =>
  withAccess(
    w,
    (a) =>
      IssuesOps.openIssue(
        a,
        acting(by),
        { create: { title }, mentions: [] },
        Date.now(),
      ).number,
  );

describe("the default branch's events", () => {
  it("says which workflows nothing starts, as the default branch's files stand", async () => {
    const follow = ".github/workflows/follow.yml";
    const w = await withFiles([{ path: follow, content: "on: check_run" }]);
    const of = () =>
      withAccess(w, (a) =>
        CiRunsSql.workflowAt(a.context.sql, a.context.entity.repoId, follow),
      );
    await drain(w, Date.now());
    expect(await of()).toMatchObject({
      canStart: false,
      unsupportedEvents: ["check_run"],
    });
    w.files = [{ path: follow, content: "on: [push, check_run]" }];
    await moveMain(w, B);
    await drain(w, Date.now());
    expect(await of()).toMatchObject({
      canStart: true,
      unsupportedEvents: ["check_run"],
    });
    // Gone from the branch, there's nothing to say of it.
    w.files = [];
    await moveMain(w, A);
    await drain(w, Date.now());
    expect(await of()).toMatchObject({ canStart: true, unsupportedEvents: [] });
  });

  it("refuses to start by hand what can't be, once the default branch's files are read, and says what starts it (githost#1159)", async () => {
    const deploy = ".github/workflows/deploy.yml";
    const w = await withFiles([
      { path: deploy, content: "on:\n  push:\n  release:\n" },
    ]);
    const start = (ref = "main") =>
      withAccess(w, (a) => {
        try {
          return CiControlOps.workflowDispatch(
            a,
            ownerAnswer,
            { workflow: "deploy.yml", ref, inputs: {} },
            Date.now(),
          ).sha;
        } catch (error) {
          return error instanceof Error ? error.message : "";
        }
      });
    const cant =
      "Workflow does not have 'workflow_dispatch' trigger, so it can't be started by hand. What starts it: push, release";
    // Not read yet, so nobody knows: taken, as before.
    expect(await start()).toBe(A);
    await drain(w, Date.now());
    expect(await start()).toBe(cant);
    // Another branch's file may differ from the default one's.
    await setRef(w, "refs/heads/topic", A, person);
    expect(await start("topic")).toBe(A);
    // A push that may have added the trigger is unread at first, and then has it.
    w.files = [{ path: deploy, content: "on: [push, workflow_dispatch]" }];
    await moveMain(w, B);
    expect(await start()).toBe(B);
    await drain(w, Date.now());
    expect(await start()).toBe(B);
    // One that doesn't parse is taken: its run says what's wrong with the file.
    w.files = [{ path: deploy, content: "on: [" }];
    await moveMain(w, C);
    await drain(w, Date.now());
    expect(await start()).toBe(C);
  });

  it("runs a schedule at the default branch's last commit, as who last changed it, with one call a push and none to fire", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("30 2 * * *") },
    ]);
    const t0 = at("2031-03-01T00:00:00Z");
    await drain(w, t0);
    expect(w.engineCalls.map(([a]) => a)).toEqual(["workflows"]);
    expect(await nextRuns(w)).toEqual([
      { path: NIGHTLY, actor: OWNER, next: "2031-03-01T02:30:00.000Z" },
    ]);
    // Someone else's push that leaves the schedule alone leaves it theirs.
    await moveMain(w, B, { accountId: 78, ownerId: null });
    await drain(w, t0);
    expect((await nextRuns(w))[0]?.actor).toBe(OWNER);
    expect(await made(w)).toEqual([]);
    const calls = w.engineCalls.length;
    const fired = at("2031-03-01T02:30:10Z");
    await drain(w, fired);
    expect(await made(w)).toEqual([
      {
        event: "schedule",
        sha: B,
        ref: "refs/heads/main",
        actor: OWNER,
        workflows: [NIGHTLY],
        title: "Nightly",
        payload: { schedule: "30 2 * * *" },
      },
    ]);
    expect(w.engineCalls).toHaveLength(calls);
    // Planned with only that workflow and its part of `github.event`, its run the owner's, named for it.
    await forgetPushes(w);
    await drive(w, fired);
    expect(starts(w)).toMatchObject([
      {
        only: [NIGHTLY],
        event: {
          event: "schedule",
          sha: B,
          actor: "acme",
          payload: { schedule: "30 2 * * *" },
        },
      },
    ]);
    expect(
      (await allRuns(w)).map((r) => [
        r?.workflowPath,
        r?.event,
        r?.title,
        r?.actor.accountId,
        r?.headOid,
      ]),
    ).toEqual([[NIGHTLY, "schedule", "Nightly", OWNER, B]]);
    expect(w.started.map((j) => j.github["event"])).toEqual([
      { schedule: "30 2 * * *" },
    ]);
    // Asleep for a week: one late run, then the next on time.
    await drain(w, at("2031-03-08T12:00:00Z"));
    expect(await made(w)).toHaveLength(2);
    expect((await nextRuns(w))[0]?.next).toBe("2031-03-09T02:30:00.000Z");
    // One clock, however often it was set.
    expect(
      await withAccess(w, (a) =>
        a.context.sql
          .exec("SELECT 1 FROM actor_queue WHERE type = 'ci/schedule'")
          .toArray(),
      ),
    ).toHaveLength(1);
    // Changed, it's the changer's; gone from the file, it's gone.
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await moveMain(w, A, { accountId: 78, ownerId: null });
    await drain(w, at("2031-03-08T12:00:00Z"));
    expect(await nextRuns(w)).toEqual([
      { path: NIGHTLY, actor: 78, next: "2031-03-09T04:00:00.000Z" },
    ]);
    w.files = [];
    await moveMain(w, B);
    await drain(w, at("2031-03-10T12:00:00Z"));
    expect(await nextRuns(w)).toEqual([]);
    expect(await made(w)).toHaveLength(2);
  });

  it("goes on running a retired agent's schedule, and stops a revoked one's", async () => {
    const agent = { accountId: AGENT_IDS + 9, ownerId: OWNER };
    const t0 = at("2031-03-01T00:00:00Z");
    const fired = at("2031-03-01T02:30:10Z");
    for (const [home, runs] of [
      [{ ended: true, retiredAt: t0 + 1 }, 1],
      [{ ended: true }, 0],
    ] as const) {
      const w = await withFiles([]);
      await drain(w, t0);
      w.files = [{ path: NIGHTLY, content: nightly("30 2 * * *") }];
      await moveMain(w, B, agent);
      await drain(w, t0);
      w.homes.set(agent.accountId, home);
      await drain(w, fired);
      await forgetPushes(w);
      await drive(w, fired);
      expect((await allRuns(w)).map((r) => r?.event)).toEqual(["schedule"]);
      expect(w.started).toHaveLength(runs);
    }
  });

  it("gives each schedule to whoever pushed it, however many pushes wait to be read", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    // 77's schedule, then, before anything is read, 78's unrelated push, or a job's.
    for (const later of [who(78), null, who(JOB_ID)]) {
      const w = await withFiles([]);
      await drain(w, t0);
      w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
      await moveMain(w, B, who(77));
      await moveMain(w, C, later);
      await drain(w, t0);
      expect(await nextRuns(w)).toEqual([
        { path: NIGHTLY, actor: 77, next: "2031-03-01T04:00:00.000Z" },
      ]);
      expect(await allRuns(w)).toEqual([]);
    }
  });

  it("gives a schedule to its own pusher when another push lands while it's being read", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    w.filesAt.set(B, [{ path: NIGHTLY, content: nightly("0 4 * * *") }]);
    w.filesAt.set(C, [
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: nightly("0 5 * * *") },
    ]);
    await moveMain(w, B, who(77));
    w.onCode = (context) => writeRef(context, "refs/heads/main", C, who(78));
    await drain(w, t0);
    expect((await nextRuns(w)).map((s) => [s.path, s.actor])).toEqual([
      [NIGHTLY, 77],
      [TRIAGE, 78],
    ]);
  });

  it("reads one author's pushes in a row once, at the last", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    const calls = w.engineCalls.length;
    for (const oid of [B, C, A, B]) await moveMain(w, oid, who(77));
    await moveMain(w, C, who(78));
    await drain(w, t0);
    expect(
      w.engineCalls
        .slice(calls)
        .map(([, p]) => (p as { readonly commit: string }).commit),
    ).toEqual([B, C]);
  });

  it("never runs a schedule a job pushed, says so once, and runs it when a person changes it", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    for (const job of [null, who(JOB_ID)]) {
      const w = await withFiles([]);
      await drain(w, t0);
      w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
      await moveMain(w, B, job);
      await drain(w, t0);
      const none = [{ path: NIGHTLY, actor: null, next: null }];
      expect(await nextRuns(w)).toEqual(none);
      const [run] = await allRuns(w);
      expect((await why(w, run?.runId ?? 0))[0]).toMatch(/a job pushed it/);
      // Not the next pusher's either, and turning it off and on doesn't start it.
      await moveMain(w, C, who(78));
      await drain(w, t0);
      await set(w, "nightly.yml", false, t0);
      await set(w, "nightly.yml", true, t0);
      await drain(w, at("2031-03-03T00:00:00Z"));
      expect(await nextRuns(w)).toEqual(none);
      expect(await made(w)).toEqual([]);
      expect(await allRuns(w)).toHaveLength(1);
      w.files = [{ path: NIGHTLY, content: nightly("0 5 * * *") }];
      await moveMain(w, A, who(78));
      await drain(w, at("2031-03-03T00:00:00Z"));
      expect(await nextRuns(w)).toEqual([
        { path: NIGHTLY, actor: 78, next: "2031-03-03T05:00:00.000Z" },
      ]);
    }
  });

  it("gives another default branch's schedules to who chose it, and later ones to their pushers", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    await drain(w, t0);
    w.filesAt.set(B, [{ path: TRIAGE, content: nightly("0 5 * * *") }]);
    await setRef(w, "refs/heads/dev", B, who(77));
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      context.entity = { ...context.entity, defaultBranch: "dev" };
      context.storage.transactionSync(() =>
        RecordEvent.event(
          context,
          {
            type: "repo.edited",
            actor: who(78),
            subject: { kind: "repo", id: String(w.repoId) },
            payload: { defaultBranchFrom: "main" },
          },
          t0,
          byOf(context.sql, "writer", who(78)),
        ),
      );
    });
    // Pushed after the switch, before the read: still its pusher's.
    w.filesAt.set(C, [
      { path: TRIAGE, content: nightly("0 5 * * *") },
      { path: NIGHTLY, content: nightly("0 6 * * *") },
    ]);
    await setRef(w, "refs/heads/dev", C, who(79));
    await pushed(w, "refs/heads/dev", B, C, who(79));
    await drain(w, t0);
    expect((await nextRuns(w)).map((s) => [s.path, s.actor])).toEqual([
      [NIGHTLY, 79],
      [TRIAGE, 78],
    ]);
  });

  it("reads a long history it never read only as it stands, as the owner's", async () => {
    const w = await world();
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    for (let i = 0; i < 51; i++)
      await setRef(w, "refs/heads/main", A, who(77 + (i % 2)));
    const calls = w.engineCalls.length;
    await open(w, "It breaks");
    await drain(w, Date.now());
    expect(w.engineCalls).toHaveLength(calls + 1);
    expect((await nextRuns(w))[0]?.actor).toBe(OWNER);
  });

  it("goes on past a push it can't read for 6 hours, its schedules nobody's", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    w.files = null;
    await moveMain(w, B, who(77));
    await moveMain(w, C, who(78));
    for (let m = 0; m <= 366; m += 5) await drain(w, t0 + m * 60_000);
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await drain(w, t0 + 7 * 3600_000);
    expect(await nextRuns(w)).toEqual([
      { path: NIGHTLY, actor: null, next: null },
    ]);
  });

  it("tries the tip for as long as it can't be read, so its schedule isn't lost", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([]);
    await drain(w, t0);
    w.files = null;
    await moveMain(w, B, who(77));
    for (let m = 0; m <= 9 * 60; m += 5) await drain(w, t0 + m * 60_000);
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await drain(w, t0 + 10 * 3600_000);
    expect((await nextRuns(w)).map((s) => [s.path, s.actor])).toEqual([
      [NIGHTLY, 77],
    ]);
  });

  it("says on a failed run that an issue's workflows couldn't be started in 6 hours", async () => {
    const t0 = Date.now() + 60_000;
    const w = await withFiles([{ path: TRIAGE, content: "on: [issues]" }]);
    await drain(w, t0);
    w.files = null;
    await moveMain(w, B, who(77));
    const number = await open(w, "It breaks", 78);
    for (let m = 0; m <= 370; m += 5) await drain(w, t0 + m * 60_000);
    const [run, ...rest] = await allRuns(w);
    expect(rest).toEqual([]);
    expect(run).toMatchObject({
      workflowPath: ".github/workflows",
      event: "issues",
      conclusion: "failure",
      actor: { accountId: 78 },
    });
    // Nothing of it can be run again, and the page leaves the button out for the same reason.
    await expect(
      withAccess(w, (a) =>
        CiControlOps.rerun(
          a,
          ownerAnswer,
          run?.runId ?? 0,
          { kind: "all" },
          t0 + 7 * 3600_000,
        ),
      ),
    ).rejects.toThrow("no workflow of this run started");
    expect((await why(w, run?.runId ?? 0))[0]).toMatch(
      new RegExp(
        `^The workflows this change to #${String(number)} starts didn't start\\. githost tried for 6 hours\\.`,
      ),
    );
    // Once, and it isn't started late.
    w.files = [{ path: TRIAGE, content: "on: [issues]" }];
    await drain(w, t0 + 8 * 3600_000);
    expect(await made(w)).toEqual([]);
    expect(await allRuns(w)).toHaveLength(1);
  });

  it("says once for a tip it can't read, and not for each comment, where no workflow is known to listen", async () => {
    const t0 = Date.now() + 60_000;
    const w = await withFiles([]);
    await drain(w, t0);
    w.files = null;
    await moveMain(w, B, who(77));
    for (const title of ["One", "Two", "Three"]) await open(w, title, 78);
    for (let m = 0; m <= 370; m += 5) await drain(w, t0 + m * 60_000);
    const [run, ...rest] = await allRuns(w);
    expect(rest).toEqual([]);
    expect(run).toMatchObject({
      workflowPath: ".github/workflows",
      headOid: B,
      conclusion: "failure",
    });
    expect((await why(w, run?.runId ?? 0))[0]).toContain(
      "it can't say whether this change to #1, or anything on an issue or any run since, should have started one",
    );
  });

  it("fails a run whose account is gone after a few tries, saying so, and plans nothing", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    w.gone.add(OWNER + 1);
    await withAccess(w, (a) => a.context.sql.exec("DELETE FROM ci_dispatches"));
    await pushed(w, "refs/heads/x", A, B, who(OWNER + 1));
    const t0 = Date.now();
    for (let i = 0; i < 4; i++) await step(w, t0 + i * 10 * 60_000);
    expect(await rows(w)).toMatchObject([
      { state: "failed", error: "The account it would run as doesn't exist" },
    ]);
    expect(starts(w)).toEqual([]);
    expect(await allRuns(w)).toMatchObject([
      { headOid: B, conclusion: "failure" },
    ]);
  });

  it("keeps sooner and later schedules on one clock, each with its own cron", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: nightly("*/30 * * * *") },
    ]);
    await drain(w, at("2031-03-01T03:00:30Z"));
    for (let m = 1; m <= 180; m++)
      await drain(w, at("2031-03-01T03:00:30Z") + m * 60_000);
    const ran = (await made(w)).map((d) => d.workflows[0]);
    expect(ran.filter((p) => p === TRIAGE)).toHaveLength(6);
    expect(ran.filter((p) => p === NIGHTLY)).toHaveLength(1);
    expect((await made(w)).map((d) => d.payload["schedule"])).toEqual(
      ran.map((p) => (p === TRIAGE ? "*/30 * * * *" : "0 4 * * *")),
    );
  });

  it("shows a schedule it can't read as a failed run that says why, once a commit", async () => {
    const w = await withFiles([{ path: NIGHTLY, content: nightly("@daily") }]);
    await drain(w, Date.now());
    await drain(w, Date.now());
    const [run, ...rest] = await allRuns(w);
    expect(rest).toEqual([]);
    expect(run).toMatchObject({ conclusion: "failure", headOid: A });
    expect((await why(w, run?.runId ?? 0))[0]).toMatch(
      /nightly\.yml: on\.schedule: .*@daily/s,
    );
  });

  it("tries the read again when the engine fails, and then has the schedule", async () => {
    const w = await withFiles([]);
    w.files = null;
    const t0 = at("2031-03-01T00:00:00Z");
    await withAccess(w, (a) =>
      a.context.sql.exec("UPDATE actor_queue SET scheduled = ?", t0),
    );
    await drain(w, t0);
    expect(await nextRuns(w)).toEqual([]);
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    expect(await drain(w, t0 + 14_000)).toBe(0);
    await drain(w, t0 + 15_000);
    expect(await nextRuns(w)).toHaveLength(1);
  });

  it("starts the workflows that listen for an issue's or a comment's event, with GitHub's body", async () => {
    const ALL = ".github/workflows/all.yml";
    const TALK = ".github/workflows/talk.yml";
    const w = await withFiles([
      {
        path: TRIAGE,
        content: "name: Triage\non:\n  issues:\n    types: [opened]",
      },
      { path: ALL, content: "on: [issues]" },
      { path: TALK, content: "on: issue_comment" },
      { path: ".github/workflows/ci.yml", content: "on: push" },
    ]);
    await drain(w, Date.now());
    const calls = w.engineCalls.length;
    const number = await open(w, "It breaks");
    await drain(w, Date.now());
    const [opened] = await made(w);
    expect(opened).toMatchObject({
      event: "issues",
      sha: A,
      ref: "refs/heads/main",
      actor: 77,
      workflows: [ALL, TRIAGE],
      title: "It breaks",
      payload: {
        action: "opened",
        issue: { number, title: "It breaks", user: { login: "u77" } },
        sender: { login: "u77" },
      },
    });
    await withAccess(w, (a) =>
      IssuesOps.commentOn(
        a,
        acting(78),
        { number, body: "Here too", mentions: [] },
        Date.now(),
      ),
    );
    await drain(w, Date.now());
    expect((await made(w))[1]).toMatchObject({
      event: "issue_comment",
      actor: 78,
      workflows: [TALK],
      payload: { action: "created", comment: { body: "Here too" } },
    });
    // Nothing read again: what they listen for is known.
    expect(w.engineCalls).toHaveLength(calls);
    // Opened by a job: nothing, as on GitHub.
    await open(w, "From a job", JOB_ID);
    await drain(w, Date.now());
    expect(await made(w)).toHaveLength(2);

    // Planned with only those, and the body, which their jobs have as `github.event`.
    await drive(w);
    const asked = starts(w).filter((s) => s.event.event !== "push");
    expect(asked).toMatchObject([
      {
        only: [ALL, TRIAGE],
        event: { event: "issues", actor: "u77", payload: { action: "opened" } },
      },
      {
        only: [TALK],
        event: {
          event: "issue_comment",
          actor: "u78",
          payload: { action: "created" },
        },
      },
    ]);
    expect(asked.map((s) => s.files.map((f) => f.path).sort(byText))).toEqual([
      [ALL, TRIAGE],
      [TALK],
    ]);
    const runs = (await allRuns(w)).filter((r) => r?.event !== "push");
    expect(
      runs
        .map((r) => [r?.workflowPath, r?.event, r?.title, r?.actor.accountId])
        .sort((x, y) => byText(String(x[0]), String(y[0]))),
    ).toEqual([
      [ALL, "issues", "It breaks", 77],
      [TALK, "issue_comment", "It breaks", 78],
      [TRIAGE, "issues", "It breaks", 77],
    ]);
    const events = w.started.map(
      (j) => (j.github["event"] as { action?: string } | undefined)?.action,
    );
    expect(events.filter((a) => a === "opened")).toHaveLength(2);
    expect(events.filter((a) => a === "created")).toHaveLength(1);
    expect(
      w.started.find((j) => j.workflow.path === TALK)?.github["event"],
    ).toMatchObject({
      action: "created",
      comment: { body: "Here too" },
      issue: { number, title: "It breaks" },
    });
  });

  it("keeps nothing of an issue's words in the runs it started once it's deleted, and has them back with it (githost#551)", async () => {
    const SECRET = "zanzibar";
    const w = await withFiles([
      { path: TRIAGE, content: "name: Triage\non: [issues, issue_comment]" },
      { path: ".github/workflows/ci.yml", content: "on: push" },
    ]);
    await drain(w, Date.now());
    await drive(w);
    const number = await open(w, "The " + SECRET + " leak");
    await withAccess(w, (a) =>
      IssuesOps.commentOn(
        a,
        acting(78),
        { number, body: SECRET + " again", mentions: [] },
        Date.now(),
      ),
    );
    await drain(w, Date.now());
    await drive(w);
    const issueRuns = async () =>
      (await allRuns(w)).filter((r) => r?.event.startsWith("issue") === true);
    const titles = async () => (await issueRuns()).map((r) => r?.title);
    const title = "The " + SECRET + " leak";
    expect(await titles()).toEqual([title, title]);
    const runId = (await issueRuns())[0]?.runId ?? 0;
    // Those stored before a run said which issue started it learn it (migrations/ci/0042); a push's has none.
    const said = await withAccess(w, ({ context: { sql } }) => {
      sql.exec("DROP INDEX ci_runs_issue");
      sql.exec("DROP INDEX ci_dispatches_issue");
      sql.exec("ALTER TABLE ci_runs DROP COLUMN issue");
      sql.exec(runIssue);
      return sql
        .exec<{ event: string; issue: number | null }>(
          "SELECT event, issue FROM ci_runs ORDER BY run_id",
        )
        .toArray();
    });
    expect(said.map((r) => r.event)).toContain("push");
    expect(said.map((r) => r.issue)).toEqual(
      said.map((r) => (r.event.startsWith("issue") ? number : null)),
    );
    /** Runs `runId` again as its owner, or says why not. */
    const again = () =>
      withAccess(w, (a) => {
        a.context.sql.exec(
          "UPDATE ci_runs SET status = 'completed', conclusion = 'failure'",
        );
        // A run that ends lets go of its plan, which has its event.
        const ran = a.context.sql
          .exec<{ runId: number }>("SELECT run_id AS runId FROM ci_plans")
          .toArray();
        for (const r of ran) CiPlansSql.dropRun(a.context.sql, r.runId);
        try {
          CiControlOps.rerun(
            a,
            ownerAnswer,
            runId,
            { kind: "all" },
            Date.now(),
          );
          return "queued";
        } catch (error) {
          return String(error);
        }
      });
    /** The tables here with the issue's words in them, but the issue's own. */
    const holding = () =>
      withAccess(w, ({ context: { sql } }) =>
        sql
          .exec<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB 'ci_*' ORDER BY name",
          )
          .toArray()
          .map((r) => r.name)
          .filter((name) =>
            JSON.stringify(
              sql.exec("SELECT * FROM " + name).toArray(),
            ).includes(SECRET),
          ),
      );

    await withAccess(w, (a) =>
      IssuesDelete.deleteIssue(a, acting(OWNER), number, Date.now()),
    );
    expect(await titles()).toEqual([null, null]);
    expect(await again()).toMatch(/issue that started this run was deleted/);
    await withAccess(w, (a) =>
      IssuesDelete.restoreIssue(a, acting(OWNER), number, Date.now()),
    );
    expect(await titles()).toEqual([title, title]);
    expect(await again()).toBe("queued");
    await withAccess(w, (a) =>
      a.context.sql.exec(
        "UPDATE ci_dispatches SET state = 'cancelled' WHERE rerun_of IS NOT NULL",
      ),
    );

    await withAccess(w, (a) => {
      IssuesDelete.deleteIssue(a, acting(OWNER), number, Date.now());
      IssuesDelete.purgeIssue(a, number, Date.now());
    });
    await drain(w, Date.now() + 1_000);
    for (let i = 0; i < 20; i++)
      await withAccess(w, (a) => IssuesOps.sweep(a, Date.now() + 1_000));
    expect(await titles()).toEqual([null, null]);
    expect(await holding()).toEqual([]);
    expect(await again()).toMatch(/issue that started this run was deleted/);
  });

  it("plans only the workflows judged here, and shows them queued by name", async () => {
    const w = await withFiles([
      { path: TRIAGE, content: "name: Triage\non: issues" },
      { path: ".github/workflows/ci.yml", content: "on: push" },
    ]);
    await drain(w, Date.now());
    await step(w); // the push
    w.planned.length = 0;
    await open(w, "It breaks");
    await drain(w, Date.now());
    const calls = w.engineCalls.length;
    await step(w);
    expect(starts(w)).toMatchObject([
      {
        only: [TRIAGE],
        event: { event: "issues", actor: "u77", payload: { action: "opened" } },
      },
    ]);
    expect(starts(w)[0]?.files.map((f) => f.path)).toEqual([TRIAGE]);
    // The one read is the plan's own, of the files at the default branch's tip.
    expect(w.engineCalls.slice(calls)).toMatchObject([
      ["workflows", { commit: A }],
    ]);
    const run = (await allRuns(w)).find((r) => r?.event === "issues");
    expect(run).toMatchObject({
      status: "queued",
      title: "It breaks",
      workflowName: "Triage",
      actor: { accountId: 77 },
    });
  });

  it("starts a pull's workflows for any of its types, with GitHub's pull_request body", async () => {
    const LABELS = ".github/workflows/labels.yml";
    const w = await withFiles([
      { path: LABELS, content: "on:\n  pull_request:\n    types: [labeled]" },
      { path: ".github/workflows/ci.yml", content: "on: pull_request" },
    ]);
    await drain(w, Date.now());
    await step(w); // the push
    w.planned.length = 0;
    const number = await withAccess(w, (a) => {
      const { sql } = a.context;
      const n = IssuesSql.allocateNumber(sql, "pull", 1);
      IssuesSql.insert(sql, {
        repoId: w.repoId,
        number: n,
        title: "Fix the parser",
        body: "",
        author: { accountId: 77, ownerId: null },
        isPull: true,
        authorRelation: "owner",
        act: null,
        milestone: null,
        createdAt: 1,
      });
      PullsSql.insert(sql, {
        number: n,
        head: { ref: "refs/heads/fix", oid: A, repoId: w.repoId },
        base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
        draft: false,
        maintainerCanModify: true,
        waitingOn: { kind: "reviewers", accounts: [] },
        topic: null,
        act: actOf(77),
      });
      a.context.storage.transactionSync(() =>
        RecordEvent.event(
          a.context,
          {
            type: "pulls.labeled",
            actor: { accountId: 78, ownerId: null },
            subject: { kind: "pull", id: String(n) },
            payload: { label: { name: "ready" } },
          },
          Date.now(),
          byOf(a.context.sql, "writer"),
        ),
      );
      return n;
    });
    await drain(w, Date.now());
    await step(w);
    // The planner is given GitHub's body as `github.event`, and judges the types against `pr.action`.
    expect(starts(w)).toMatchObject([
      {
        event: {
          event: "pull_request",
          actor: "u78",
          pr: { number, action: "labeled" },
          payload: {
            action: "labeled",
            number,
            label: { name: "ready" },
            pull_request: { number, title: "Fix the parser", merged: false },
            sender: { login: "u78" },
          },
        },
      },
    ]);
    expect(starts(w)[0]).not.toHaveProperty("only");
    // A run only of the workflow whose types name it: `on: pull_request` is opened, synchronize, reopened.
    expect(
      (await allRuns(w))
        .filter((r) => r?.event === "pull_request")
        .map((r) => r?.workflowPath),
    ).toEqual([LABELS]);
  });

  it("runs pull_request_target at the default branch's tip as the repository's own for a fork's pull, held in a public repository until an admin allows it", async () => {
    const TARGET = ".github/workflows/target.yml";
    const w = await withFiles([
      workflow(
        {
          on: { pull_request_target: {} },
          jobs: { build: { secrets: ["TOKEN"] } },
        },
        TARGET,
      ),
    ]);
    await runInDurableObject(w.stub, async (instance: RepoDomain) => {
      const context = instance.view(reads(env.directory));
      if (context === undefined) throw new Error("not constructed");
      await CiSecretsOps.putSecret(
        { context, claims: undefined, iss: undefined },
        "token",
        await CiSecretsOps.sealedFor(context, "s3cr3t"),
        1,
      );
    });
    await drain(w, Date.now());
    await step(w); // the push
    w.planned.length = 0;
    // A stranger's pull from a fork, its head at B.
    const pullEvent = (n: number | null, type: Events.Type) =>
      withAccess(w, (a) => {
        const { sql } = a.context;
        let number = n;
        if (number === null) {
          number = IssuesSql.allocateNumber(sql, "pull", 1);
          IssuesSql.insert(sql, {
            repoId: w.repoId,
            number,
            title: "Fix the parser",
            body: "",
            author: { accountId: 78, ownerId: null },
            isPull: true,
            authorRelation: "none",
            act: null,
            milestone: null,
            createdAt: 1,
          });
          PullsSql.insert(sql, {
            number,
            head: { ref: "refs/heads/fix", oid: B, repoId: w.repoId + 1000 },
            base: { ref: "refs/heads/main", oid: A, repoId: w.repoId },
            draft: false,
            maintainerCanModify: true,
            waitingOn: { kind: "reviewers", accounts: [] },
            topic: null,
            act: actOf(78),
          });
        }
        const at = number;
        a.context.storage.transactionSync(() =>
          RecordEvent.event(
            a.context,
            {
              type,
              actor: { accountId: 78, ownerId: null },
              subject: { kind: "pull", id: String(at) },
              payload: {},
            },
            Date.now(),
            byOf(a.context.sql),
          ),
        );
        return at;
      });
    const number = await pullEvent(null, "pulls.opened");
    await drain(w, Date.now());
    await drive(w);
    // The default branch's workflow at its tip, the pull's head named beside it, GitHub's body.
    expect(
      starts(w).filter((s) => s.event.event === "pull_request_target"),
    ).toMatchObject([
      {
        event: {
          sha: A,
          ref: "refs/heads/main",
          pr: { number, fork: true, headSha: B, action: "opened" },
          payload: { action: "opened", pull_request: { number } },
        },
      },
    ]);
    const target = (await allRuns(w)).filter(
      (r) => r?.event === "pull_request_target",
    );
    expect(target).toMatchObject([
      { headOid: A, headBranch: "main", workflowPath: TARGET },
    ]);
    // The repository's own run: not held for the fork's author, with its secrets.
    expect(target[0]?.conclusion).not.toBe("action_required");
    expect(w.started.map((j) => j.secrets)).toEqual([{ TOKEN: "s3cr3t" }]);

    // Public, it's held, and the run says how to allow it.
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const context = instance.view(reads(env.directory));
      if (context === undefined) throw new Error("not constructed");
      context.entity = { ...context.entity, visibility: "public" };
      expect(CiTargetOps.pullTarget(context)).toEqual({
        allowed: false,
        held: true,
        workflows: [TARGET],
      });
    });
    await pullEvent(number, "pulls.synchronized");
    await drain(w, Date.now());
    await drive(w);
    const held = (await allRuns(w)).filter(
      (r) => r?.event === "pull_request_target",
    )[1];
    expect(held).toMatchObject({ status: "completed", conclusion: "failure" });
    expect((await why(w, held?.runId ?? 0)).join(" ")).toContain(
      "An admin can allow it under Settings, Actions",
    );
    expect(w.started).toHaveLength(1);

    // Allowed, the next pull event runs it.
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const context = instance.view(reads(env.directory));
      if (context === undefined) throw new Error("not constructed");
      expect(CiTargetOps.setPullTarget(context, { allowed: true })).toEqual({
        allowed: true,
        held: false,
        workflows: [TARGET],
      });
    });
    await pullEvent(number, "pulls.reopened");
    await drain(w, Date.now());
    await drive(w);
    expect(w.started).toHaveLength(2);
  });

  it("records no pull_request_target dispatch where no default-branch workflow asks for it with that action", async () => {
    const w = await withFiles([
      { path: ".github/workflows/ci.yml", content: "on: pull_request" },
      {
        path: ".github/workflows/target.yml",
        content: "on:\n  pull_request_target:\n    types: [labeled]",
      },
    ]);
    await drain(w, Date.now());
    await step(w);
    expect(await pullEvents(w, "pulls.opened", {})).toEqual(["pull_request"]);
  });

  it("runs the default branch's pull_request_target for a head with no workflow file, and nothing of the head's", async () => {
    const w = await withFiles([
      {
        path: ".github/workflows/target.yml",
        content: "on: pull_request_target",
      },
    ]);
    await drain(w, Date.now());
    await step(w);
    expect(
      await pullEvents(w, "pulls.synchronized", { workflows: false }),
    ).toEqual(["pull_request_target"]);
    // Not known, as a fork's push is: the head's are asked for too.
    expect(await pullEvents(w, "pulls.synchronized", {})).toEqual([
      "pull_request_target",
      "pull_request",
      "pull_request_target",
    ]);
  });

  it("stops a schedule whose workflow file a push took away, and then reads nothing for pushes with none", async () => {
    const t0 = at("2031-03-01T00:00:00Z");
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("30 2 * * *") },
    ]);
    await drain(w, t0);
    expect(await nextRuns(w)).toHaveLength(1);
    w.files = [];
    const none = { workflows: false };
    await setRef(w, "refs/heads/main", B, person);
    await pushed(w, "refs/heads/main", A, B, person, undefined, none);
    expect(await drain(w, t0)).toBe(1);
    expect(await nextRuns(w)).toEqual([]);
    const calls = w.engineCalls.length;
    await setRef(w, "refs/heads/main", C, person);
    await pushed(w, "refs/heads/main", B, C, person, undefined, none);
    expect(await drain(w, t0)).toBe(0);
    expect(w.engineCalls).toHaveLength(calls);
    expect(await drain(w, at("2031-03-01T02:30:10Z"))).toBeLessThan(2);
    expect(await made(w)).toEqual([]);
  });

  it("gives an issue's run the secrets: it runs the default branch's own workflow, whoever opened it", async () => {
    // JSON, which is YAML: ci-triggers reads its `on:`, the fake planner its job's secrets.
    const file = workflow(
      { on: ["issues"], jobs: { build: { secrets: ["TOKEN"] } } },
      TRIAGE,
    );
    const w = await withFiles([file]);
    await withAccess(w, async (access) =>
      CiSecretsOps.putSecret(
        access,
        "token",
        await CiSecretsOps.sealedFor(access.context, "s3cr3t"),
        1,
      ),
    );
    await drain(w, Date.now());
    await open(w, "It breaks");
    await drain(w, Date.now());
    await drive(w);
    const run = (await allRuns(w)).find((r) => r?.event === "issues");
    expect(run).toMatchObject({ noSecrets: null });
    expect(w.started.map((j) => j.secrets)).toEqual([{ TOKEN: "s3cr3t" }]);
  });

  it("starts nothing of a disabled workflow: no schedule, event, push, hand or re-run", async () => {
    const ci = ".github/workflows/ci.yml";
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: "on: issues" },
      { path: ci, content: "on: push" },
    ]);
    const t0 = at("2031-03-01T00:00:00Z");
    await drain(w, t0);
    for (const p of ["nightly.yml", TRIAGE, "ci.yml"])
      await set(w, p, false, t0);
    expect(await stateOf(w, ci)).toBe("disabled_manually");
    // Who did and when is kept with it, and each is in the audit log, once however often it's asked.
    await set(w, "ci.yml", false, at("2031-03-01T01:00:00Z"));
    const kept = await withAccess(w, ({ context: { sql } }) => ({
      turned: CiRunsSql.workflowAt(sql, w.repoId, ci)?.turned,
      entries: sql
        .exec<{ entry: string }>("SELECT entry FROM audit_log")
        .toArray()
        .filter((r) => r.entry.includes("disabled_manually"))
        .map((r) => r.entry.includes(ci)),
    }));
    expect(kept).toEqual({
      turned: { by: who(78), at: t0 },
      entries: [false, false, true],
    });
    await drain(w, at("2031-03-02T00:00:00Z"));
    await open(w, "It breaks");
    await drain(w, at("2031-03-02T00:00:00Z"));
    expect(await made(w)).toEqual([]);
    await step(w);
    expect(await allRuns(w)).toEqual([]);
    // Nor is the planner asked to find that out.
    expect(starts(w)).toEqual([]);
    await expect(
      withAccess(w, (a) =>
        CiControlOps.workflowDispatch(
          a,
          ownerAnswer,
          { workflow: "ci.yml", ref: "main", inputs: {} },
          t0,
        ),
      ),
    ).rejects.toThrow(/disabled/);
    // A push doesn't turn it back on; a person does, and its schedule goes on from now.
    await moveMain(w, B);
    await drain(w, at("2031-03-02T00:00:00Z"));
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_manually");
    await set(w, "nightly.yml", true, at("2031-03-05T12:00:00Z"));
    expect((await nextRuns(w))[0]?.next).toBe("2031-03-06T04:00:00.000Z");
    await drain(w, at("2031-03-06T04:00:00Z"));
    expect(await made(w)).toHaveLength(1);
  });

  it("starts nothing of a workflow disabled after its dispatch was made, before it's planned", async () => {
    const ci = ".github/workflows/ci.yml";
    const w = await withFiles([{ path: ci, content: "on: push" }]);
    const now = Date.now();
    await drain(w, now);
    expect(await rows(w)).toMatchObject([{ state: "pending" }]);
    await set(w, "ci.yml", false, now);
    await step(w);
    expect(starts(w)).toEqual([]);
    expect(await allRuns(w)).toEqual([]);
    expect(w.started).toEqual([]);
    expect(await rows(w)).toMatchObject([{ state: "cancelled" }]);
    // Off is the file's, whatever branch it's on: a push to another starts nothing either.
    await setRef(w, "refs/heads/topic", B, person);
    await pushed(w, "refs/heads/topic", "0".repeat(40), B, person);
    await step(w);
    expect(starts(w)).toEqual([]);
    expect(await allRuns(w)).toEqual([]);
    await set(w, "ci.yml", true, now);
    await setRef(w, "refs/heads/topic", C, person);
    await pushed(w, "refs/heads/topic", B, C, person);
    await step(w);
    expect(starts(w)).toHaveLength(1);
  });

  it("reads a restored repository's workflows when one is enabled, and starts its schedule", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    await drain(w, at("2031-03-01T00:00:00Z"));
    // As a restore leaves it (export.test.ts): its workflows registered, none read, nothing queued.
    await withAccess(w, ({ context: { sql } }) => {
      sql.exec("DELETE FROM ci_schedules");
      sql.exec(
        "UPDATE ci_default_state SET learned = NULL, read_to = 0, armed = NULL WHERE id = 1",
      );
      sql.exec("DELETE FROM actor_queue WHERE type LIKE 'ci/%'");
    });
    await drain(w, at("2031-03-03T00:00:00Z"));
    expect(await nextRuns(w)).toEqual([]);
    expect(await made(w)).toEqual([]);
    await set(w, "nightly.yml", true, at("2031-03-05T12:00:00Z"));
    await drain(w, at("2031-03-05T12:00:00Z"));
    expect((await nextRuns(w))[0]?.next).toBe("2031-03-06T04:00:00.000Z");
    await drain(w, at("2031-03-06T04:00:00Z"));
    expect(await made(w)).toHaveLength(1);
  });

  it("disables a public repository's schedules after 60 days without activity, until someone changes or enables them", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    await runInDurableObject(w.stub, (instance: RepoDomain) => {
      const context = instance.context;
      if (context === undefined) throw new Error("not constructed");
      context.entity = { ...context.entity, visibility: "public" };
    });
    const start = Date.now();
    const DAY = 24 * 3600_000;
    await drain(w, start);
    await drain(w, start + 59 * DAY);
    expect(await stateOf(w, NIGHTLY)).toBe("active");
    const ran = (await made(w)).length;
    await drain(w, start + 62 * DAY);
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_inactivity");
    expect(await nextRuns(w)).toMatchObject([{ next: null }]);
    expect(await made(w)).toHaveLength(ran);
    w.files = [{ path: NIGHTLY, content: nightly("0 5 * * *") }];
    await moveMain(w, B);
    await drain(w, start + 62 * DAY);
    expect(await stateOf(w, NIGHTLY)).toBe("active");
    expect((await nextRuns(w))[0]?.next).not.toBeNull();
  });

  it("leaves a fork's schedules disabled, and one added since on", async () => {
    const w = await world();
    w.files = [{ path: NIGHTLY, content: nightly("0 4 * * *") }];
    await withAccess(w, (a) => {
      CiDefaultOps.forked(a.context.sql, Date.now());
    });
    await setRef(w, "refs/heads/main", A, person);
    await drain(w, Date.now());
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_fork");
    expect(await nextRuns(w)).toMatchObject([{ next: null }]);
    w.files = [
      { path: NIGHTLY, content: nightly("0 4 * * *") },
      { path: TRIAGE, content: nightly("0 6 * * *") },
    ];
    await moveMain(w, B);
    await drain(w, Date.now());
    expect(await stateOf(w, NIGHTLY)).toBe("disabled_fork");
    expect(await stateOf(w, TRIAGE)).toBe("active");
  });

  it("stops the clock while the repository is deleted, and goes on from when it's back", async () => {
    const w = await withFiles([
      { path: NIGHTLY, content: nightly("0 4 * * *") },
    ]);
    await drain(w, at("2031-03-01T00:00:00Z"));
    const live = (state: "live" | "deleted") =>
      runInDurableObject(w.stub, (instance: RepoDomain) => {
        const context = instance.context;
        if (context === undefined) throw new Error("not constructed");
        context.entity = { ...context.entity, state };
      });
    await live("deleted");
    await drain(w, at("2031-03-03T00:00:00Z"));
    expect(await made(w)).toEqual([]);
    await live("live");
    await withAccess(w, (a) =>
      a.context.storage.transactionSync(() =>
        RecordEvent.event(
          a.context,
          {
            type: "repo.restored",
            actor: person,
            subject: { kind: "repo", id: String(w.repoId) },
            payload: {},
          },
          at("2031-03-05T12:00:00Z"),
          byOf(a.context.sql),
        ),
      ),
    );
    await drain(w, at("2031-03-06T03:59:00Z"));
    expect(await made(w)).toEqual([]);
    await drain(w, at("2031-03-06T04:00:00Z"));
    expect(await made(w)).toHaveLength(1);
  });
});

describe("what a push to the default branch writes of its workflows", () => {
  it("is a name no longer than a run keeps, and the file's path where it has none", async () => {
    const file = (n: string, name: string) => ({
      path: `.github/workflows/${n}.yml`,
      content: `name: ${name}\non: [push]\n`,
    });
    const w = await withFiles([file("a", "x".repeat(400)), file("b", '""')]);
    await drain(w, Date.now());
    const names = await withAccess(w, ({ context }) =>
      context.sql
        .exec<{ name: string }>("SELECT name FROM ci_workflows ORDER BY path")
        .toArray()
        .map((r) => r.name),
    );
    expect(names).toEqual(["x".repeat(255), ".github/workflows/b.yml"]);
  });

  it("is what changed in them, and nothing when they're as they were", async () => {
    const files = (types: string) =>
      ["a", "b", "c", "d"].map((n) => ({
        path: `.github/workflows/${n}.yml`,
        content: `name: ${n}\non:\n  push:\n  issues:\n    types: [${n === "d" ? types : "opened"}]\n`,
      }));
    const w = await withFiles(files("opened"));
    const listened = () =>
      withAccess(w, ({ context }) => [
        context.sql
          .exec("SELECT event, path, types FROM ci_listeners ORDER BY path")
          .toArray(),
        context.sql
          .exec("SELECT path, name, asks FROM ci_workflows ORDER BY path")
          .toArray(),
      ]);
    const first = await rowsOf(w.stub, () => drain(w, Date.now()));
    const was = await listened();
    expect(was.map((l) => l.length)).toEqual([4, 4]);

    await moveMain(w, B);
    const same = await rowsOf(w.stub, () => drain(w, Date.now()));
    expect(await listened()).toEqual(was);

    w.files = files("closed");
    await moveMain(w, C);
    const one = await rowsOf(w.stub, () => drain(w, Date.now()));
    const changed = await listened();
    expect(changed[0]?.slice(0, 3)).toEqual(was[0]?.slice(0, 3));
    expect(changed[0]?.[3]).toMatchObject({ types: '["closed"]' });

    // A file that's gone asks for nothing and listens to nothing.
    w.files = files("closed").slice(0, 3);
    await moveMain(w, A);
    await drain(w, Date.now());
    const left = await listened();
    expect(left[0]).toHaveLength(3);
    expect(left[1]?.[3]).toMatchObject({ asks: "[]" });

    expect(same.written).toBeLessThanOrEqual(5);
    expect(first.written).toBeGreaterThan(same.written);
    // Its row, its listener, and its place among the workflows that ask for something.
    expect(one.written).toBeLessThanOrEqual(same.written + 3);
  });
});

describe("ci/trigger's rows", () => {
  it("are so much for each workflow listening, and each read when a push is read first", async () => {
    const ceiling = CiActor.policies["ci/trigger"].rows;
    if (ceiling?.each === undefined) throw new Error("no ceiling for each");
    for (const n of [5, 50]) {
      const w = await withFiles(
        Array.from({ length: n }, (_, i) => ({
          path: `.github/workflows/w${String(i)}.yml`,
          content: "on: [issues]",
        })),
      );
      await drain(w, Date.now());
      // Listening, and then those too, the files read and those registered.
      for (const items of [n, 3 * n]) {
        if (items > n) {
          await setRef(w, "refs/heads/main", B, person);
          await withAccess(w, ({ context }) => {
            context.sql.exec("DELETE FROM actor_queue WHERE type = 'ci/learn'");
          });
        }
        await open(w, "It breaks");
        const m = await withAccess(
          w,
          ({ context }) =>
            context.sql
              .exec<{ payload: string }>(
                "DELETE FROM actor_queue WHERE type = 'ci/trigger' RETURNING payload",
              )
              .toArray()[0],
        );
        if (m === undefined) throw new Error("no trigger queued");
        const message = JSON.parse(m.payload) as CiDefaultOps.Message;
        if (message.type !== "ci/trigger") throw new Error("not a trigger");
        const r = await rowsOf(w.stub, () =>
          withAccess(w, ({ context }) =>
            CiDefaultOps.receiveTrigger(context, message, Date.now()),
          ),
        );
        expect(r.read).toBeLessThanOrEqual(
          ceiling.read + ceiling.each.read * items,
        );
        expect(r.written).toBeLessThanOrEqual(
          ceiling.written + ceiling.each.written * items,
        );
      }
    }
  });
});

describe("the checks a rule may require before anything has run", () => {
  it("are the jobs the default branch's files name, for the events that check a pull request", async () => {
    const w = await withFiles([
      workflow(
        {
          on: ["pull_request"],
          jobs: { test: { matrix: ["22", "24"] }, late: { matrix: "late" } },
        },
        ".github/workflows/ci.yml",
      ),
      workflow(
        { on: ["push"], jobs: { lint: {}, "test (22)": {} } },
        ".github/workflows/lint.yml",
      ),
      // It never runs on a pull request's commit, so a rule that required it would wait for good.
      workflow(
        { on: ["issues"], jobs: { triage: {} } },
        ".github/workflows/triage.yml",
      ),
      workflow(
        { on: ["push"], error: "Invalid workflow file", jobs: { bad: {} } },
        ".github/workflows/bad.yml",
      ),
    ]);
    const names = () => withAccess(w, (a) => CiJobNames.jobNames(a));
    expect(await names()).toEqual(["lint", "test (22)", "test (24)"]);
    expect(w.started).toEqual([]);
  });
});
