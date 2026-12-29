// The repository's jobs in flight (ci/pump, one queued for the repository): each has a container of
// its own, and this starts them, watches them and stops them, a few at a time. A pump:
//
//   1. ends what's past a limit: a job not heard from, one whose container never came, one told to
//      stop that didn't;
//   2. stops the containers of jobs that are over, and tells the runners of those that should stop;
//   3. says which jobs hold a place and which want one, in one call to the payer's Tenant, which
//      answers who may start. A job keeps its place until its container is stopped;
//   4. starts the jobs that have a place, each handed what it's given as it's sent: its secrets are
//      opened here and nowhere else, and never queued or stored; its keys' object is told which saved
//      keys it may use, and answers their stand-ins, never a key. A stop ends those first.
//      One an agent set going is asked about first, so stopping an agent keeps secrets from every job
//      of its that hasn't started (ci-stop-ops.ts; one that's running ends at its next report).
//
// A job whose `runs-on` says `self-hosted` goes to a person's own computer instead (githost#463): it
// takes no place, since the places are githost's Containers, and is sent to one of the computers
// offered to the repository that match it, one call to that computer's queue, which hands githostd
// only its id. githostd then takes it whole (takeOnComputer), and only then are its secrets opened.
//
// Two promises the engine's JobDomain relies on (apps/engine/src/job-domain.ts): a job that's over is
// always stopped, whoever said it was over; and it's never sent again. Pumps run one at a time, so a
// stop always follows the start it's for.
//
// Nothing here throws, as in ci-step-ops.ts: a call that fails is made again later.
import { failureLine } from "@githost/lib/failure-line";
import { capPerms } from "@githost/lib/claims";
import { countItems } from "@githost/lib/row-meter-part";
import type * as Plan from "@githost/engine/plan";
import type * as Keys from "../keys/keys.ts";
import type * as Jobs from "../repo/jobs-port.ts";
import { mintComputerReport, mintJobClaims } from "../repo/mint.ts";
import { atLimit } from "../repo/over-limit.ts";
import type * as Repo from "../repo/repo.ts";
import * as KeysClient from "../keys/keys-client.ts";
import * as KeysTold from "../keys/keys-told.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import { HttpError } from "@githost/lib/http-error";
import type * as RunnerQueue from "../runner-queue/runner-queue.ts";
import * as CiCancelOps from "./ci-cancel-ops.ts";
import * as CiComputersOps from "./ci-computers-ops.ts";
import * as CiComputersSql from "./ci-computers-sql.ts";
import * as CiEnvironmentSecretsOps from "./ci-environment-secrets-ops.ts";
import * as CiEnvironmentVariablesOps from "./ci-environment-variables-ops.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import type * as Plans from "./ci-plans.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import { messageOf, retryDelay } from "./ci-retry.ts";
import * as CiReviewsAgain from "./ci-reviews-again.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as CiSecretsOps from "./ci-secrets-ops.ts";
import * as CiStopOps from "./ci-stop-ops.ts";
import * as CiSql from "./ci-sql.ts";

/**
 * Most starts a pump makes, and most stops and cancels together: as many as keep PUMP_COST within the
 * Repo's alarm budget (routes.ts ALARM_BUDGETS; alarms.test.ts), or the drain never runs the pump.
 */
const STARTS = 3;
const STOPS = 3;
/** The most jobs past a limit one pump ends. */
const TROUBLES = 16;
/**
 * A pump's most calls: the Tenant's; a start's three (the agent's home, its keys, its container); a stop's two; and
 * the keys of each job past a limit it ends.
 */
const PUMP_COST = 1 + 3 * STARTS + 2 * STOPS + TROUBLES;
/** What a start, a stop or a cancel reads and writes, in the items a pump counts (countItems). */
const SENT_ITEMS = 10;
/** What ending a job reads and writes, in them: its events and why it ended, as ci/step's. */
const ENDED_ITEMS = 16;
/** Most jobs of one repository that hold or ask for a place: what one ask may name (places-ops). */
const MAX_ACTIVE = 1500;
const MAX_WANTS = 256;
/** The most items a pump counts: each job in flight, and what it starts, stops and ends. */
const PUMP_ITEMS =
  MAX_ACTIVE +
  MAX_WANTS +
  SENT_ITEMS * (STARTS + STOPS) +
  ENDED_ITEMS * (TROUBLES + MAX_WANTS);

/** A running job reports every 30 s, written down every 5 minutes: not heard from in this long, it's gone. */
const SILENT_MS = 15 * 60_000;
/** A job whose container couldn't be started in this long fails. */
const NEVER_MS = 6 * 3600_000;
/** The same for a person's own computer, GitHub's 24 hours: a laptop closed for the night takes it in the morning. */
const NEVER_ON_COMPUTER_MS = 24 * 3600_000;
/** A job whose runner took it this long ago and never reported. */
const MUTE_MS = 10 * 60_000;
/** How long a job told to stop has for its `always()` steps (GitHub's 5 minutes), and to say so. */
const STUBBORN_MS = 6 * 60_000;
/** A container that can't be stopped has stopped itself by now (the engine's JOB_LIMIT_MS, and more). */
const STOPPED_MS = 7 * 3600_000;
/** Asked again this long after a start was taken, unless the job reported: its object may have lost it. */
const RESEND_MS = 2 * 60_000;
/** While jobs are in flight the pump looks at least this often, which renews their places. */
const LOOK_MS = 5 * 60_000;
/** The Tenant couldn't be asked: when it's asked again. */
const ASK_AGAIN_MS = 60_000;

const LOST: CiJobsOps.Failure = {
  title: "The runner stopped answering",
  why: "Nothing was heard from this job for 15 minutes, so it ended failed. Re-run it to try again.",
  cause: "machine-lost",
};
const UNCONFIRMED: CiJobsOps.Failure = {
  title: "The stop wasn't confirmed",
  why: "This job was told to stop and its machine never said it had, so it ended cancelled.",
  cancelled: true,
  cause: "stop-unconfirmed",
};
/** Nothing was asked for a machine yet when `sentAt` is null: it was never ready to have one. */
const never = (
  sentAt: number | null,
  error: string | null,
  onComputer: boolean,
): CiJobsOps.Failure => ({
  title: "Not started",
  why:
    (onComputer
      ? "No computer took this job in 24 hours"
      : sentAt === null
        ? "githost couldn't get this job ready to start in 6 hours"
        : "No machine could be started for this job in 6 hours") +
    (error === null ? "." : " (last: " + error + ")."),
  cause: "no-machine",
});
const MUTE: CiJobsOps.Failure = {
  title: "The runner never reported",
  why: "A machine took this job and nothing was heard from it, so it ended failed. Re-run it to try again.",
  cause: "never-taken",
};

async function pump(context: Repo.Context, now: number): Promise<void> {
  const { sql, storage, ports, entity } = context;
  const { repoId } = entity;
  // Arming replaces the one waiting, but not one that was held: that one ends here if another is due.
  const armed = CiPlansSql.selectPumpDue(sql);
  if (armed !== null && armed > now) return;
  const ended = storage.transactionSync(() => {
    CiPlansSql.disarmPump(sql);
    return endTroubled(context, now);
  });
  // Their keys before anything else, so no keyed use of theirs gets through while the rest goes on.
  await Promise.all(ended.map((jobId) => endKeys(context, jobId)));

  const stops = CiPlansSql.selectDue(sql, "stopping", now, STOPS);
  const cancels = CiPlansSql.selectUntold(sql, STOPS - stops.length);
  await Promise.all([
    ...stops.map((job) => stop(context, job, now)),
    ...cancels.map(async (job) => {
      // A computer's job hears it in its next report's answer: nothing else reaches it.
      if (job.computerAsks === undefined)
        await ports.jobs.cancel(repoId, job.jobId);
      CiPlansSql.setCancelSent(sql, job.jobId, now);
    }),
  ]);

  const asked = await askForPlaces(context, now);
  storage.transactionSync(() => {
    const placed = CiPlansSql.placeComputerJobs(sql, now, MAX_WANTS);
    countItems(placed.length);
    if (placed.length > 0)
      MergeQueueOps.jobsPlaced(
        accessOf(context),
        CiSql.headsOf(sql, placed),
        now,
      );
  });
  const starts = CiPlansSql.selectDue(sql, "starting", now, STARTS);
  await Promise.all(starts.map((job) => start(context, job, now)));

  storage.transactionSync(() => {
    const next = CiPlansSql.selectNext(sql);
    // Each look at the jobs in flight reads each of them, the waiting ones too: a row or two each.
    countItems(
      next.inFlight +
        SENT_ITEMS * (starts.length + stops.length + cancels.length) +
        ENDED_ITEMS * ended.length,
    );
    const at: number[] = [];
    if (next.active) at.push(now + LOOK_MS);
    if (next.due !== null) at.push(next.due);
    if (next.untold) at.push(now);
    if (next.cancelAt !== null) at.push(next.cancelAt + STUBBORN_MS);
    if (!asked) at.push(now + ASK_AGAIN_MS);
    // At once when there's more than one pump does, but never for a time that has passed.
    if (at.length > 0)
      CiPlansSql.armPump(
        sql,
        Math.max(now, Math.min(...at)),
        asked ? undefined : true,
      );
  });
}

const accessOf = (context: Repo.Context): Repo.ContextAccess => ({
  context,
  claims: undefined,
  iss: undefined,
});

/** Job `jobId` ends failed, if it isn't over. In the caller's transaction. */
function fail(
  context: Repo.Context,
  jobId: number,
  failure: CiJobsOps.Failure,
  now: number,
): void {
  const found = CiStopOps.liveJob(context, jobId);
  if (found !== undefined)
    CiJobsOps.failJob(accessOf(context), found.check, found.run, failure, now);
}

/** These jobs end failed, those that aren't over, and each of their runs is settled once. In the caller's transaction. */
function endAll(
  context: Repo.Context,
  jobIds: readonly number[],
  failure: CiJobsOps.Failure,
  now: number,
): void {
  const runs = new Set<number>();
  for (const jobId of jobIds) {
    const found = CiStopOps.liveJob(context, jobId);
    if (found === undefined) continue;
    const { check, run } = found;
    CiJobsOps.putFailed(accessOf(context), check, run, failure, now);
    runs.add(run.runId);
  }
  CiCancelOps.settleRuns(accessOf(context), runs, now);
}

/**
 * Jobs past a limit end, in the caller's transaction: what they hold is stopped as any job's is. Returns
 * the jobs it ended, whose keys the caller ends next. Each run is settled once, after the last of its
 * jobs ended here: settling reads every job it has.
 */
function endTroubled(context: Repo.Context, now: number): number[] {
  const { sql } = context;
  const at: CiPlansSql.Limits = {
    silent: now - SILENT_MS,
    never: now - NEVER_MS,
    neverOnComputer: now - NEVER_ON_COMPUTER_MS,
    stubborn: now - STUBBORN_MS,
  };
  const ended: number[] = [];
  const runs = new Set<number>();
  const end = (jobId: number, failure: CiJobsOps.Failure): void => {
    const found = CiStopOps.liveJob(context, jobId);
    if (found === undefined) return;
    const { check, run } = found;
    CiJobsOps.putFailed(accessOf(context), check, run, failure, now);
    runs.add(run.runId);
  };
  for (const { jobId, what } of CiPlansSql.selectTrouble(sql, at, TROUBLES)) {
    ended.push(jobId);
    if (what === "silent") end(jobId, LOST);
    else if (what === "never") {
      const job = CiPlansSql.selectJob(sql, jobId);
      end(
        jobId,
        never(
          job?.sentAt ?? null,
          job?.error ?? null,
          (job?.computerAsks ?? null) !== null,
        ),
      );
    } else end(jobId, UNCONFIRMED);
    // One whose check run is over already, however that came about, isn't in flight.
    CiPlansSql.setOver(sql, jobId, now);
  }
  CiCancelOps.settleRuns(accessOf(context), runs, now);
  return ended;
}

/** A job that's over: its container is stopped, and its place is free once it is. */
async function stop(
  context: Repo.Context,
  job: Plans.Job,
  now: number,
): Promise<void> {
  const { sql, ports, entity } = context;
  // A computer's job had no container and no saved keys: githost refuses its calls now it's over,
  // which is what stops it there.
  if (job.computerAsks !== undefined) {
    CiPlansSql.setStopped(sql, job.jobId);
    return;
  }
  // Its keys first, so its next use fails even while its container is still being stopped. Ended already
  // when its last report came or the pump ended it: this is the retry.
  await endKeys(context, job.jobId);
  try {
    await ports.jobs.stop(entity.repoId, job.jobId);
  } catch (error) {
    if (now - (job.placedAt ?? 0) < STOPPED_MS) {
      CiPlansSql.setRetry(
        sql,
        job.jobId,
        now + retryDelay(job.tries + 1),
        messageOf(error),
      );
      return;
    }
  }
  CiPlansSql.setStopped(sql, job.jobId);
}

/**
 * One ask of the payer's Tenant: every job here that holds a place, and those that want one. It
 * renews, gives back and takes at once. At a limit for the month those that want one end, saying why, and
 * what holds one goes on. Whether it was answered, or had nothing to ask.
 */
async function askForPlaces(
  context: Repo.Context,
  now: number,
): Promise<boolean> {
  const { sql, storage, ports, entity } = context;
  const holds = CiPlansSql.selectHolding(sql, MAX_ACTIVE).map(String);
  const wants = CiPlansSql.selectWanting(
    sql,
    Math.min(MAX_WANTS, MAX_ACTIVE - holds.length),
  ).map(String);
  const any = holds.length + wants.length > 0;
  // With none, it's told so once: what they held is given back.
  if (!any && !CiPlansSql.selectTold(sql)) return true;
  try {
    const { granted, refused } = await ports.tenant.places(entity.tenantId, {
      kind: "job",
      holder: String(entity.repoId),
      holds,
      wants,
    });
    // Each job given its place is marked, and its commit looked up: an item more.
    countItems(granted.length);
    storage.transactionSync(() => {
      if (refused !== undefined) {
        countItems(ENDED_ITEMS * wants.length);
        endAll(context, wants.map(Number), atLimit(refused), now);
      }
      for (const name of granted) CiPlansSql.setPlaced(sql, Number(name), now);
      CiPlansSql.setTold(sql, any);
      // A merge group's check timeout begins when its jobs get their places (checksDue).
      MergeQueueOps.jobsPlaced(
        { context, claims: undefined, iss: undefined },
        CiSql.headsOf(sql, granted.map(Number)),
        now,
      );
    });
    return true;
  } catch (error) {
    console.error(
      failureLine(`ci: places for r${String(entity.repoId)}`, error),
    );
    return false;
  }
}

/** Ask for a job's container, and give it the job. Asked again, it's the same start. */
async function start(
  context: Repo.Context,
  job: Plans.Job,
  now: number,
): Promise<void> {
  const { sql, storage, ports } = context;
  if (job.computerAsks !== undefined) {
    await startOnComputer(context, job, job.computerAsks, now);
    return;
  }
  let sent: Jobs.Started;
  try {
    // Throws when the agent's home can't say, and is asked again, so the job neither starts nor ends.
    const why = await CiStopOps.cutOff(accessOf(context), job.jobId);
    // Looked at again after that: what's over is never sent, nor ended twice.
    if (CiPlansSql.selectJob(sql, job.jobId)?.phase !== "starting") return;
    if (why !== undefined) {
      storage.transactionSync(() => {
        fail(
          context,
          job.jobId,
          {
            title: "Not started",
            why:
              why +
              ", so this job was cancelled before it was given any secrets. Someone who may write here can re-run it.",
            cancelled: true,
          },
          now,
        );
      });
      return;
    }
    const req = await jobFor(context, job, now);
    // Ended while its secrets were opened: what's over is never sent.
    if (CiPlansSql.selectJob(sql, job.jobId)?.phase !== "starting") return;
    if (req === undefined) {
      storage.transactionSync(() => {
        fail(
          context,
          job.jobId,
          { title: "Not started", why: "Its run is gone" },
          now,
        );
        CiPlansSql.setOver(sql, job.jobId, now);
      });
      return;
    }
    // Its environment's rules may have changed while it queued, or while its secrets were opened.
    if (!CiReviewsAgain.mayLeave(accessOf(context), job.jobId, now)) {
      await endKeys(context, job.jobId);
      return;
    }
    // Before the call: whatever comes of it, there may be a container to stop.
    CiPlansSql.setSent(sql, job.jobId, now, now + RESEND_MS);
    sent = await ports.jobs.start(req);
  } catch (error) {
    sent = { kind: "retry", error: messageOf(error) };
  }
  switch (sent.kind) {
    case "taken":
      // The next try is under way, and the job's page says why the last one failed (Ci.Wait).
      if (sent.failed !== undefined)
        CiPlansSql.setRetry(sql, job.jobId, now + RESEND_MS, sent.failed);
      if (sent.handed && now - (job.sentAt ?? now) > MUTE_MS)
        storage.transactionSync(() => {
          // Not one that reported while this was asked.
          if (CiPlansSql.selectJob(sql, job.jobId)?.phase === "starting")
            fail(context, job.jobId, MUTE, now);
        });
      return;
    case "refused": {
      const why = sent.error;
      storage.transactionSync(() => {
        fail(context, job.jobId, { title: "The runner refused it", why }, now);
      });
      return;
    }
    case "retry":
      CiPlansSql.setRetry(
        sql,
        job.jobId,
        now + retryDelay(job.tries + 1),
        sent.error,
      );
  }
}

/** Asked for by every job, though its workflow names neither (crates/workflow plan.rs). */
const DEBUG_SECRETS: readonly string[] = [
  "ACTIONS_STEP_DEBUG",
  "ACTIONS_RUNNER_DEBUG",
];

/**
 * What a job calls its run's secret `name`: that, or, in a called workflow that isn't given them by
 * their own names, each name the call passes it on by.
 */
const calledNames = (
  call: Plan.Call | undefined,
  name: string,
): readonly string[] =>
  call === undefined || call.inherit
    ? [name]
    : Object.entries(call.secrets).flatMap(([called, caller]) =>
        caller === name ? [called] : [],
      );

/**
 * The job as its runner takes it, with the secrets it names and no others, its own token, and the saved keys
 * it may use until its container has surely stopped (STOPPED_MS), unless a stop ends them first.
 */
async function jobFor(
  context: Repo.Context,
  job: Plans.Job,
  now: number,
): Promise<Jobs.Job | undefined> {
  const keyed = job.computerAsks === undefined;
  const { sql, entity, env } = context;
  const plan = CiPlansSql.selectRun(sql, job.runId);
  const found = CiStopOps.liveJob(context, job.jobId);
  if (plan === undefined || found === undefined) return undefined;
  const { check, run } = found;
  const repo: Plan.Json | undefined = plan.github["repository"];
  const secrets = plan.trusted
    ? await CiSecretsOps.secretsFor(context, job.secrets)
    : {};
  // Its environment's, by the job's own names, over any other of the name. Its rules were met before it
  // came this far (ci-reviews-ops.ts), and are looked at once more after this, and a run that's given none of the repository's gets none of these.
  const deploys =
    plan.trusted && job.environment !== undefined
      ? await CiEnvironmentSecretsOps.secretsFor(context, job.environment)
      : {};
  // A fork's run gets no key, as it gets no secret. Nor does a job on a person's computer: a key's
  // stand-in is answered only behind githost's own way out of a Container.
  const keys: Keys.JobAnswer =
    plan.trusted && keyed
      ? await KeysClient.startJob(
          await KeysTold.accessOf(context),
          { repoId: entity.repoId },
          job.jobId,
          {
            names: job.secrets === "all" ? null : job.secrets,
            secrets: Object.keys(secrets),
            endsAt: now + STOPPED_MS,
          },
        )
      : { keys: [], shadowed: [] };
  const { call } = job;
  const source =
    call === undefined
      ? plan.source
      : CiPlansSql.selectCall(sql, job.runId, call.path);
  if (source === undefined) return undefined;
  const given = new Set([
    ...Object.keys(secrets).flatMap((name) => calledNames(call, name)),
    ...Object.keys(deploys),
    ...keys.keys.flatMap((k) => calledNames(call, k.name)),
  ]);
  return {
    repoId: String(entity.repoId),
    jobId: job.jobId,
    repo: typeof repo === "string" ? repo : "",
    sha: run.headOid,
    branch: plan.branch,
    workflow: { path: call?.path ?? plan.path, source },
    job: job.fileId,
    key: check.key ?? "",
    name: check.name,
    matrix: job.matrix,
    strategy: job.strategy,
    needs: job.needs,
    github: plan.github,
    inputs: call?.inputs ?? plan.inputs,
    // Its environment's over the repository's, over the organization's, to the jobs its secrets go to.
    vars: {
      ...CiSecretsOps.varsOf(context, plan.orgVars),
      ...(plan.trusted && job.environment !== undefined
        ? CiEnvironmentVariablesOps.varsFor(context, job.environment)
        : {}),
    },
    secrets: {
      ...Object.fromEntries(
        Object.entries(secrets).flatMap(([name, value]) =>
          calledNames(call, name).map((n) => [n, value]),
        ),
      ),
      ...deploys,
    },
    allSecrets: job.secrets === "all",
    unset:
      !plan.trusted || job.secrets === "all"
        ? []
        : job.secrets
            .filter((name) => !DEBUG_SECRETS.includes(name))
            .flatMap((name) => calledNames(call, name))
            .filter((name) => !given.has(name)),
    instance: job.instance,
    keys: keys.keys.flatMap((k) =>
      calledNames(call, k.name)
        .filter((name) => !(name in deploys))
        .map((name) => ({ ...k, name })),
    ),
    shadowed: [
      ...keys.shadowed.flatMap((name) => calledNames(call, name)),
      ...keys.keys.flatMap((k) =>
        calledNames(call, k.name).filter((name) => name in deploys),
      ),
    ],
    everyKey: plan.trusted && keyed && job.secrets === "all",
    githubToken: await mintJobClaims(env.SERVICE_KEYS, {
      repoId: entity.repoId,
      run: run.runId,
      job: job.jobId,
      attempt: run.attempt,
      perms:
        CiRunsSql.selectJobPerms(sql, job.jobId) ??
        capPerms(CiJobsOps.DEFAULT_JOB_PERMS),
    }),
  };
}

/** How soon a job waiting for a computer that's offline asks again: a computer that comes back takes it within this. */
const OFFLINE_MS = 30_000;

/** Names as a sentence lists them: "a", "a and b", "a, b and c". */
function listed(names: readonly string[]): string {
  return names.length <= 1
    ? (names[0] ?? "")
    : names.slice(0, -1).join(", ") + " and " + (names.at(-1) ?? "");
}

/** Why no computer here can take a job asking `asks`: none matches, or its run isn't trusted. */
function noComputer(
  context: Repo.Context,
  asks: Plan.Computer,
  trusted: boolean,
): CiJobsOps.Failure {
  const wanted = [
    "self-hosted",
    ...(asks.os === undefined ? [] : [asks.os === "macos" ? "macOS" : "Linux"]),
    ...(asks.arch === undefined
      ? []
      : [asks.arch === "arm64" ? "ARM64" : "X64"]),
  ].join(", ");
  const any = CiComputersSql.countComputers(context.sql) > 0;
  return {
    title: "No computer for this job",
    why: !trusted
      ? "A run from a fork's pull request, or one that needed approval, never runs on somebody's own computer"
      : any
        ? "None of the computers offered to this repository is " +
          wanted +
          ". A computer's person offers it to a repository on the computer's page."
        : "No computer is offered to this repository for workflows. A computer's person offers it on the computer's page, under Workflows.",
    cause: "no-machine",
  };
}

/**
 * Send a `self-hosted` job to a computer offered here that matches it, taking turns among them: one
 * call, to that computer's queue, which hands githostd only its id while the computer is connected.
 * One that's offline is passed over, and the job waits, saying which computers could take it. One
 * whose queue says it no longer takes this repository's jobs is taken off the list.
 */
async function startOnComputer(
  context: Repo.Context,
  job: Plans.Job,
  asks: Plan.Computer,
  now: number,
): Promise<void> {
  const { sql, storage, entity } = context;
  let why: string | undefined;
  try {
    why = await CiStopOps.cutOff(accessOf(context), job.jobId);
  } catch (error) {
    CiPlansSql.setRetry(
      sql,
      job.jobId,
      now + retryDelay(job.tries + 1),
      messageOf(error),
    );
    return;
  }
  if (CiPlansSql.selectJob(sql, job.jobId)?.phase !== "starting") return;
  const plan = CiPlansSql.selectRun(sql, job.runId);
  if (why !== undefined || plan === undefined) {
    storage.transactionSync(() => {
      fail(
        context,
        job.jobId,
        why === undefined
          ? { title: "Not started", why: "Its run is gone" }
          : {
              title: "Not started",
              why:
                why +
                ", so this job was cancelled before it was given any secrets. Someone who may write here can re-run it.",
              cancelled: true,
            },
        now,
      );
      if (plan === undefined) CiPlansSql.setOver(sql, job.jobId, now);
    });
    return;
  }
  const matching = plan.trusted ? CiComputersSql.selectMatching(sql, asks) : [];
  const computer = matching[0];
  if (computer === undefined) {
    storage.transactionSync(() => {
      fail(context, job.jobId, noComputer(context, asks, plan.trusted), now);
    });
    return;
  }
  if (!CiReviewsAgain.mayLeave(accessOf(context), job.jobId, now)) return;
  // Before the call: only this computer may take it from now, and the next job tries another first.
  storage.transactionSync(() => {
    CiPlansSql.setComputer(sql, job.jobId, {
      id: computer.runnerId,
      name: computer.name,
    });
    CiComputersSql.setTried(sql, computer.runnerId, now);
    CiPlansSql.setSent(sql, job.jobId, now, now + RESEND_MS);
  });
  const repo: Plan.Json | undefined = plan.github["repository"];
  let answer: RunnerQueue.WorkflowEnqueued;
  try {
    answer = await context.ports.jobs.computer(computer.runnerId, {
      repoId: entity.repoId,
      jobId: job.jobId,
      repo: typeof repo === "string" ? repo : "",
    });
  } catch (error) {
    CiPlansSql.setRetry(
      sql,
      job.jobId,
      now + retryDelay(job.tries + 1),
      messageOf(error),
    );
    return;
  }
  const names = listed(matching.map((c) => c.name));
  switch (answer.kind) {
    case "taken":
      return;
    case "offline":
      CiPlansSql.setRetry(
        sql,
        job.jobId,
        now + OFFLINE_MS,
        matching.length === 1
          ? names + " is offline"
          : names + " could take it, and " + computer.name + " is offline",
      );
      return;
    case "refused":
      CiPlansSql.setRetry(
        sql,
        job.jobId,
        now + OFFLINE_MS,
        computer.name + " can't take workflow jobs (" + answer.why + ")",
      );
      return;
    case "not-offered":
      // Removed, revoked, or no longer taking this repository's jobs: it's off the list, and the
      // job goes to another at once.
      CiComputersOps.computerGone(accessOf(context), computer.runnerId, now);
      CiPlansSql.setRetry(
        sql,
        job.jobId,
        now,
        computer.name + " no longer takes this repository's jobs",
      );
  }
}

/** What githostd runs: crates/runner one.rs JobReq, with the credential its reports are made with. */
type ComputerJob = Omit<Jobs.Job, "instance" | "keys"> & {
  readonly reportToken: string;
  /** The computer's name, as offered here: what the job's log says it ran on. */
  readonly computer: string;
};

/**
 * A job sent to a computer that's off the list by now goes to another at once, rather than when its
 * answer is overdue. One that has gone to another already is left alone.
 */
function passOn(
  context: Repo.Context,
  jobId: number,
  runnerId: string,
  now: number,
): void {
  const { sql, storage } = context;
  storage.transactionSync(() => {
    const job = CiPlansSql.selectJob(sql, jobId);
    if (job?.phase !== "starting" || job.computer?.id !== runnerId) return;
    CiPlansSql.setRetry(
      sql,
      jobId,
      now,
      job.computer.name + " no longer takes this repository's jobs",
    );
    CiPlansSql.armPump(sql, now);
  });
}

/**
 * POST /ci/computer-jobs/:jobId/take, on a computer's runner claims: the job, whole, with its secrets
 * opened now and never before. Only the computer it was sent to may take it, while it waits to be
 * taken or (a lost answer) is that computer's already; 403 for another computer, 409 once it's over.
 * As it's handed over, whoever offered the computer has to administer the repository still, else the
 * computer is taken off and the job goes to another; and whoever set the job going has to be able to
 * push here still. Taking it counts as hearing from it, so it isn't sent again.
 */
async function takeOnComputer(
  access: Repo.ContextAccess,
  jobId: number,
  now: number,
): Promise<ComputerJob> {
  const { context } = access;
  const { sql, entity, env } = context;
  const claims = access.claims;
  const runnerId = claims?.kind === "runner" ? claims.runner : undefined;
  const notSent = (): HttpError =>
    new HttpError({
      status: 403,
      type: "forbidden",
      message: "job " + String(jobId) + " wasn't sent to this computer",
    });
  const job = CiPlansSql.selectJob(sql, jobId);
  if (
    runnerId === undefined ||
    job === undefined ||
    job.computerAsks === undefined ||
    job.computer?.id !== runnerId
  )
    throw notSent();
  const offered = CiComputersSql.selectComputer(sql, runnerId);
  // Taken off since it was sent: the yes has to stand as the job is handed over.
  if (offered === undefined) {
    passOn(context, jobId, runnerId, now);
    throw notSent();
  }
  if (
    (job.phase !== "starting" && job.phase !== "running") ||
    job.cancelAt !== null
  )
    throw new HttpError({
      status: 409,
      type: "conflict",
      message:
        "job " + String(jobId) + " is over, or no longer waits to be taken",
    });
  // Whoever said yes may have lost their role since, or the repository changed hands. Nothing tells the
  // list so, and their computer would go on being given code and secrets that aren't theirs to see.
  if (
    !(await CiStopOps.administersHere(accessOf(context), offered.offeredBy))
  ) {
    CiComputersOps.computerGone(accessOf(context), runnerId, now);
    passOn(context, jobId, runnerId, now);
    throw notSent();
  }
  const why = await CiStopOps.cutOff(accessOf(context), jobId);
  if (why !== undefined)
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: why + ", so this job doesn't start",
    });
  // Asked as it's handed over, not only as it was queued: a job runs as the computer's person, so it's
  // set going only by someone who can push here still (an outsider's comment or issue, or a pull
  // request's `pull_request_target`, sets one going too).
  if (!(await CiStopOps.setGoingByWriters(accessOf(context), jobId))) {
    const refusal =
      "Whoever set this run going can't push to this repository, so it doesn't run on somebody's own computer";
    context.storage.transactionSync(() => {
      fail(context, jobId, { title: "Not started", why: refusal }, now);
    });
    throw new HttpError({ status: 409, type: "conflict", message: refusal });
  }
  const req = await jobFor(context, job, now);
  // Read again after the last wait before it's marked taken: a computer taken off meanwhile left this
  // job alone, since it wasn't the computer's yet. From here on, taking the computer off ends it.
  if (
    CiPlansSql.selectJob(sql, jobId)?.computer?.id !== runnerId ||
    CiComputersSql.selectComputer(sql, runnerId) === undefined
  ) {
    passOn(context, jobId, runnerId, now);
    throw notSent();
  }
  // Sent to a computer that was offline, it may have waited long for it.
  if (
    job.phase === "starting" &&
    !CiReviewsAgain.mayLeave(accessOf(context), jobId, now)
  )
    throw new HttpError({
      status: 409,
      type: "conflict",
      message:
        "job " +
        String(jobId) +
        " waits again: its environment's rules changed",
    });
  if (req === undefined || !CiPlansSql.heard(sql, jobId, now))
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "job " + String(jobId) + " is over",
    });
  const { instance: _instance, keys: _keys, ...rest } = req;
  return {
    ...rest,
    reportToken: await mintComputerReport(env.SERVICE_KEYS, {
      repoId: entity.repoId,
      jobId,
    }),
    computer: job.computer.name,
  };
}

/**
 * A job's keys ended, as soon as the job is over (its last report, or the pump ending it), before anything
 * else follows. Never throws: keys that can't be ended never hold up the rest. The pump's stop tries again,
 * and once the container is stopped nothing can use them; their end time (STOPPED_MS) bounds them anyway.
 */
async function endKeys(context: Repo.Context, jobId: number): Promise<void> {
  try {
    await KeysClient.endJob(
      await KeysTold.accessOf(context),
      { repoId: context.entity.repoId },
      jobId,
    );
  } catch (error) {
    console.error(failureLine(`ci: keys of job ${String(jobId)}`, error));
  }
}

export {
  LOOK_MS,
  PUMP_ITEMS,
  MUTE_MS,
  PUMP_COST,
  RESEND_MS,
  SILENT_MS,
  STARTS,
  STOPS,
  STUBBORN_MS,
  endKeys,
  pump,
  takeOnComputer,
};
