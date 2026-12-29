// The events that run the default branch's workflows at its last commit, whatever they're about:
// `schedule`, `issues`, `issue_comment` and `workflow_run`, as GitHub's. What fires is decided here, and only here.
//
// The default branch's workflow files are read once each time it moves (ci/learn), and what they
// listen for is kept in SQL: an issue nobody listens for costs one lookup, and a schedule's next run
// is a row. An event that fires becomes one ordinary dispatch naming the workflows it starts, with
// its part of `github.event`, so admission, the queued runs, the runner and cancelling are the same
// as a push's.
//
// Schedules run off each repository's own queue and alarm. Nothing holds everyone's.
//
// As on GitHub: a schedule's actor is who last changed it, so the default branch's pushes are read in
// order, each at its own commit. What a job's token does starts nothing, and a schedule it pushes
// never runs (GitHub refuses that push): someone could have a job push one and so run as someone
// else. A public repository nobody
// touches for 60 days has its scheduled workflows disabled, and so does a new fork.
import { wordsShown } from "@githost/lib/failure-line";
import { isBuiltinBot } from "@githost/directory/read";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import { codeGrant } from "../code/code-ops.ts";
import type * as Events from "../events/events.ts";
import * as DefaultChecksOps from "../default-checks/default-checks-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { eventBody } from "../webhooks/webhooks-body.ts";
import * as WebhooksEvents from "../webhooks/webhooks-events.ts";
import * as WebhooksOps from "../webhooks/webhooks-ops.ts";
import type * as CiAsks from "./ci-asks.ts";
import { nextRun, runAfter, type Schedule } from "./ci-cron.ts";
import * as CiDefaultSql from "./ci-default-sql.ts";
import * as CiDispatchOps from "./ci-dispatch-ops.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import * as CiRerun from "./ci-rerun.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import { DEFAULT_BRANCH_EVENTS, listeningOf } from "./ci-triggers.ts";

/** GitHub's: a public repository with no activity this long has its scheduled workflows disabled. */
const IDLE_MS = 60 * 24 * 3600_000;
/** The most schedules one ci/schedule starts; a full batch queues the next at once. */
const SCHEDULE_BATCH = 50;
/** A branch pushed more than this before its first read is read only as it stands (a restored one). */
const MAX_FIRST_READS = 50;
/** A failed read is tried again for this long. The next push or issue reads again in any case. */
const RETRY_HORIZON_MS = 6 * 3600_000;

/** Past that, how often the default branch's tip is tried. */
const SLOW_RETRY_MS = 30 * 60_000;

/** When a failing message was first tried, and how often; absent on its first try. */
interface Tried {
  readonly since: number;
  readonly tries: number;
}

interface LearnMessage {
  readonly type: "ci/learn";
  readonly tried?: Tried | undefined;
}

interface TriggerMessage {
  readonly type: "ci/trigger";
  /** The event, in the repository's log. */
  readonly seq: number;
  /** Whose act it was (events/record.ts): its runs'. */
  readonly act: Acts.Id;
  /** For a run that moved (ci-follow-ops.ts): what the runs it starts take from it. */
  readonly after?: Dispatch.After | undefined;
  readonly tried?: Tried | undefined;
}

interface ScheduleMessage {
  readonly type: "ci/schedule";
  /** What it was armed for: one that isn't the armed one was replaced by a sooner one. */
  readonly due: number;
}

type CiDefaultMessage = LearnMessage | TriggerMessage | ScheduleMessage;

/** What CI's own work records: not someone using the repository. */
const CI_KINDS: ReadonlySet<Events.SubjectKind> = new Set([
  "run",
  "job",
  "suite",
  "check",
  "status",
]);

/** Have `message` run by `at`: one like it already waiting does, brought forward. */
function enqueue(
  sql: Repo.Context["sql"],
  message: CiDefaultMessage,
  at: number,
  failing?: true,
): void {
  QueueSql.ensure(sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: at,
    failing,
  });
}

/** The default branch's last commit; undefined while it has none. */
function tipOf(
  sql: Repo.Context["sql"],
  repo: Pick<Repo.Val, "defaultBranch">,
): string | undefined {
  return RefsSql.select(sql, refOf(repo))?.oid;
}

const refOf = (repo: Pick<Repo.Val, "defaultBranch">): string =>
  "refs/heads/" + repo.defaultBranch;

/** GitHub's event for one of Repo's, when it's one that runs the default branch's workflows. */
function defaultEventOf(
  event: Events.Def,
): { readonly event: string; readonly action: string | null } | undefined {
  return WebhooksEvents.githubEvents(event).find((w) =>
    DEFAULT_BRANCH_EVENTS.some((e) => e === w.event),
  );
}

/**
 * An event recorded, inside its transaction (events/record.ts): the default branch moved, so its
 * workflows are read again; an issue or a comment someone listens for starts them. Local SQL only.
 */
function recorded(
  context: Pick<Repo.Context, "sql">,
  repo: Repo.Val,
  event: Events.Def & { readonly seq: number },
  now: number,
  by: Events.By,
): void {
  const { sql } = context;
  const person =
    event.actor === null || isBuiltinBot(event.actor.accountId)
      ? null
      : event.actor;
  if (person !== null && !CI_KINDS.has(event.subject.kind))
    CiDefaultSql.markActive(sql, now);
  if (event.type === "refs.pushed") {
    if (event.payload["ref"] !== refOf(repo)) return;
    if (readAlready(sql, refOf(repo), event.payload)) return;
    enqueue(sql, { type: "ci/learn" }, now);
    return;
  }
  if (event.type === "repo.edited" || event.type === "repo.restored") {
    // Another default branch: its workflows' schedules are whose who chose it, as GitHub's.
    if (typeof event.payload["defaultBranchFrom"] === "string") {
      CiDefaultSql.forget(sql);
      CiDefaultSql.setStart(sql, person === null ? Acts.NOBODY : by.act);
      enqueue(sql, { type: "ci/learn" }, now);
    } else resume(sql, repo, now);
    return;
  }
  if (person === null) return;
  const on = defaultEventOf(event);
  // A run's is asked for where it moves, with what goes with it (ci-follow-ops.ts).
  if (on === undefined || on.event === "workflow_run") return;
  // Not all read yet: whether anyone listens is found out when the message runs.
  if (
    CiDefaultSql.unread(sql, refOf(repo)) !== undefined ||
    CiDefaultSql.listening(sql, on.event, on.action).length > 0
  )
    enqueue(
      sql,
      {
        type: "ci/trigger",
        seq: event.seq,
        act: by.act,
      },
      now,
    );
}

/** A fork, inside its construction: its parent's schedules are read, and left disabled. */
function forked(sql: Repo.Context["sql"], now: number): void {
  CiDefaultSql.setInherited(sql);
  enqueue(sql, { type: "ci/learn" }, now);
}

/** Whether schedules run here: not in a deleted or an archived repository. */
const runsSchedules = (repo: Repo.Val): boolean =>
  repo.state === "live" && !repo.settings.archived;

/** A repository back from deleted or archived: its schedules go on from now, missed runs let go. */
function resume(sql: Repo.Context["sql"], repo: Repo.Val, now: number): void {
  if (!runsSchedules(repo) || CiDefaultSql.state(sql).armed !== null) return;
  for (const s of CiDefaultSql.schedules(sql))
    if (s.nextAt !== null) CiDefaultSql.setNext(sql, s, nextRun(s, now));
  arm(sql);
}

/** Queue ci/schedule for the next run, unless one is queued for no later. */
function arm(sql: Repo.Context["sql"]): void {
  const next = CiDefaultSql.nextDue(sql);
  if (next === null) return;
  const { armed } = CiDefaultSql.state(sql);
  if (armed !== null && armed <= next) return;
  CiDefaultSql.setArmed(sql, next);
  enqueue(sql, { type: "ci/schedule", due: next }, next);
}

/** Try `message` again later, unless it has failed for RETRY_HORIZON_MS: false, and what then is its caller's. */
function again(
  context: Repo.Context,
  message: LearnMessage | TriggerMessage,
  error: string,
  now: number,
): boolean {
  const since = message.tried?.since ?? now;
  const tries = (message.tried?.tries ?? 0) + 1;
  const last = now - since > RETRY_HORIZON_MS;
  console.warn(
    `${message.type} in ${String(context.entity.repoId)}, try ${String(tries)}${last ? ", past 6 hours" : ""}: ${wordsShown(error)}`,
  );
  if (!last)
    enqueue(
      context.sql,
      { ...message, tried: { since, tries } },
      now + CiDispatchOps.retryDelay(tries),
      true,
    );
  return !last;
}

/**
 * ci/learn: the default branch moved. At most 1 subrequest. A tip that can't be read is tried until it can: what
 * it schedules starts no other way, and there's one of these a repository.
 */
async function receiveLearn(
  context: Repo.Context,
  message: LearnMessage,
  now: number,
): Promise<void> {
  const failed = await learn(context, now);
  if (failed === null || again(context, message, failed, now)) return;
  const { sql, entity } = context;
  if (CiDefaultSql.unread(sql, refOf(entity))?.commit === tipOf(sql, entity)) {
    enqueue(sql, message, now + SLOW_RETRY_MS, true);
    return;
  }
  // Pushes wait behind the one that can't be read: go on from the last, and own up to not knowing
  // whose the schedules in between are.
  CiDefaultSql.setStart(sql, Acts.NOBODY);
  enqueue(sql, { type: "ci/learn" }, now);
}

const keyOf = (s: Schedule): string => JSON.stringify([s.cron, s.timezone]);

/** The repository's owner, named by githost rather than by anything they did. */
const ownersOwn = (repo: Repo.Val): Acts.Def => ({
  ...Acts.nobody,
  accountId: repo.ownerId,
  role: "admin",
  credential: { ...Acts.nobody.credential, kind: "service", scopes: null },
});

/** What to read next. A branch with a long history never read here is read as it stands, as its owner's. */
function nextRead(context: Repo.Context): CiDefaultSql.Unread | undefined {
  const { sql, entity } = context;
  const ref = refOf(entity);
  const { readTo, startTo } = CiDefaultSql.state(sql);
  if (
    readTo === 0 &&
    startTo === null &&
    CiDefaultSql.pushedMore(sql, ref, MAX_FIRST_READS)
  )
    CiDefaultSql.setStart(sql, ActsSql.put(sql, ownersOwn(entity)));
  return CiDefaultSql.unread(sql, ref);
}

/**
 * Whether a push of `ref`, the default branch, needs no ci/learn, as it's recorded: its tip has no
 * workflow file and nothing had a schedule, or it left the files as they were at the commit read
 * last. It's marked read here, so the next push is judged from it. One write, where a message is five
 * and an engine call.
 */
function readAlready(
  sql: Repo.Context["sql"],
  ref: string,
  push: Events.Def["payload"],
): boolean {
  const next = CiDefaultSql.unread(sql, ref);
  if (next === undefined || next.commit !== push["new"]) return false;
  const { learned, startTo } = CiDefaultSql.state(sql);
  if (startTo !== null) return false;
  if (push["workflowsKept"] === true && learned === push["old"]) {
    CiDefaultSql.setRead(sql, next);
    return true;
  }
  if (push["workflows"] !== false || CiDefaultSql.schedules(sql).length > 0)
    return false;
  CiDefaultSql.putListeners(sql, []);
  CiRunsSql.putAsks(sql, new Map());
  CiDefaultSql.setRead(sql, next);
  return true;
}

/**
 * Read what the default branch's workflows listen for after its next unread push, if there's one: the
 * engine's workflow files (1 subrequest), then one transaction. A schedule that hasn't changed keeps
 * its actor and its next run; a new one is that push's author's. More to read queues another
 * ci/learn. Null, or what went wrong.
 */
async function learn(
  context: Repo.Context,
  now: number,
): Promise<string | null> {
  const { sql } = context;
  const next = nextRead(context);
  if (next === undefined) return null;
  const { commit, by } = next;
  const ref = refOf(context.entity);
  let files: Dispatch.Workflows["files"] = [];
  if (commit !== null)
    try {
      const answer = await context.ports.engine.code<Dispatch.Workflows>(
        await codeGrant(context, null),
        "workflows",
        { commit },
      );
      if (!answer.ok) return "engine: " + answer.message;
      files = answer.value.files;
    } catch (error) {
      return "engine: " + CiDispatchOps.messageOf(error);
    }
  context.storage.transactionSync(() => {
    const { entity } = context;
    // Another default branch was chosen meanwhile, and queued its own read.
    const still = CiDefaultSql.unread(sql, refOf(entity));
    if (refOf(entity) !== ref || still === undefined || still.seq < next.seq)
      return;
    const state = CiDefaultSql.state(sql);
    const gone = new Map(
      CiDefaultSql.schedules(sql).map((s) => [s.path + "\n" + keyOf(s), s]),
    );
    const asks = new Map<string, readonly CiAsks.Ask[]>();
    const listeners: CiDefaultSql.Listener[] = [];
    countItems(files.length);
    for (const { path, content } of files) {
      const on = listeningOf(content);
      // A file that doesn't parse listens for nothing: its push's run says what's wrong with it.
      if (on === null) continue;
      // As a run clips it: Home shows it, so it goes wherever the branch's checks do.
      const named = CiJobsOps.clip(on.name ?? "").trim();
      const name = named === "" ? path : named;
      let { state: was } = CiRunsSql.registerWorkflow(
        sql,
        entity.repoId,
        { path, name },
        now,
      );
      asks.set(path, on.asks);
      for (const e of on.events)
        listeners.push({
          event: e.event,
          path,
          types: e.types,
          filter: e.filter,
        });
      const wanted = new Map(on.schedules.map((s) => [keyOf(s), s]));
      const added = [...wanted].flatMap(([key, s]) =>
        gone.delete(path + "\n" + key) ? [] : [s],
      );
      // A fork's come disabled, and a changed schedule wakes one its repository's quiet disabled.
      if (added.length > 0 && was === "active" && state.inherited === 1)
        was = "disabled_fork";
      else if (added.length > 0 && by !== null && was === "disabled_inactivity")
        was = "active";
      CiRunsSql.setWorkflowState(sql, path, was, null, now);
      for (const s of added)
        CiDefaultSql.insertSchedule(sql, {
          ...s,
          path,
          actor: by,
          act: next.act,
          nextAt: null,
        });
      if (was === "active") start(sql, path, now);
      const problem =
        on.problem ??
        (added.length > 0 && by === null && was === "active" ? NOBODYS : null);
      if (problem !== null && commit !== null)
        refuse(context, { path, name }, commit, next, {
          event: "schedule",
          title: "Not scheduled",
          why: `on.schedule: ${problem}. None of its schedules run until this is fixed.`,
        });
      if (on.runProblem !== null && commit !== null)
        refuse(context, { path, name }, commit, next, {
          event: "workflow_run",
          title: "Waits for no workflow",
          why: `on.workflow_run: ${on.runProblem}. No other workflow's run starts it until this is fixed.`,
        });
    }
    CiRunsSql.putAsks(sql, asks);
    CiDefaultSql.putListeners(sql, listeners);
    DefaultChecksOps.workflowsRead(
      context,
      new Set(files.map((f) => f.path)),
      now,
    );
    for (const s of gone.values()) CiDefaultSql.deleteSchedule(sql, s);
    CiDefaultSql.setRead(sql, next);
    if (runsSchedules(entity)) arm(sql);
    if (CiDefaultSql.unread(sql, ref) !== undefined)
      enqueue(sql, { type: "ci/learn" }, now);
  });
  return null;
}

/** The workflow's schedules that have no next run get one. */
function start(sql: Repo.Context["sql"], path: string, now: number): void {
  for (const s of CiDefaultSql.schedulesOf(sql, path))
    if (s.nextAt === null && s.actor !== null)
      CiDefaultSql.setNext(sql, s, nextRun(s, now));
}

/** The workflow's schedules stop. */
function stop(sql: Repo.Context["sql"], path: string): void {
  for (const s of CiDefaultSql.schedulesOf(sql, path))
    CiDefaultSql.setNext(sql, s, null);
}

/** Why a schedule nobody can answer for doesn't run. */
const NOBODYS =
  "a job pushed it, or githost couldn't read the push that did, so it isn't known who it runs for. Change its cron line yourself";

/**
 * A schedule that won't run, or a wait for no workflow that can be told, shows as a failed run saying why: nothing
 * would say so otherwise. The run is its pusher's, or the repository's owner's where nobody is known; it starts nothing.
 */
function refuse(
  context: Repo.Context,
  workflow: { readonly path: string; readonly name: string },
  tip: string,
  { act, by }: Pick<CiDefaultSql.Unread, "act" | "by">,
  problem: {
    readonly event: "schedule" | "workflow_run";
    readonly title: string;
    readonly why: string;
  },
): void {
  const now = Date.now();
  const run = CiDispatchOps.insertQueued(
    context,
    {
      body: {
        event: problem.event,
        sha: tip,
        ref: refOf(context.entity),
        headTitle: workflow.name,
      },
      actorId: by?.accountId ?? context.entity.ownerId,
      actorOwnerId: by?.ownerId ?? null,
      act,
    },
    workflow,
    now,
  );
  if (run !== undefined)
    CiJobsOps.failRun(
      { context, claims: undefined, iss: undefined },
      run.runId,
      {
        title: problem.title,
        why: `${workflow.path}: ${problem.why}`,
      },
      now,
    );
}

/**
 * The workflows `event`, which is GitHub's `on`, starts: those that listen for it, and for a run that moved, those that
 * wait for one of its workflow's on its branch. None for a run that's gone.
 */
function startedBy(
  { sql, entity }: Repo.Context,
  event: Events.Def,
  on: { readonly event: string; readonly action: string | null },
): string[] {
  if (on.event !== "workflow_run")
    return CiDefaultSql.listening(sql, on.event, on.action);
  const run = CiRunsSql.selectRun(sql, entity.repoId, Number(event.subject.id));
  return run === undefined
    ? []
    : CiDefaultSql.following(sql, on.action, run.workflowName, run.headBranch);
}

/**
 * ci/trigger: an issue's or a comment's event, or a run that moved, starts the default branch's workflows that listen
 * for it. At most 3 subrequests: the workflow files, when a push isn't read yet, the names in the
 * event's body and, for a run, its commit. With more pushes to read, it waits its turn behind them.
 */
async function receiveTrigger(
  context: Repo.Context,
  message: TriggerMessage,
  now: number,
): Promise<void> {
  const { sql } = context;
  const failed = await learn(context, now);
  if (failed !== null) {
    if (!again(context, message, failed, now))
      triggerFailed(context, message, failed, now);
    return;
  }
  if (CiDefaultSql.unread(sql, refOf(context.entity)) !== undefined)
    return enqueue(sql, message, now);
  const event = WebhooksOps.eventAt({ context }, message.seq);
  const sha = CiDefaultSql.state(sql).learned;
  if (event === null || event.actor === null || sha === null) return;
  const on = defaultEventOf(event);
  if (on === undefined) return;
  // A run's says what those it starts may have. Without that, none does.
  if (on.event === "workflow_run" && message.after === undefined) return;
  const workflows = startedBy(context, event, on);
  countItems(workflows.length);
  if (workflows.length === 0) return;
  let payload: Record<string, unknown>;
  try {
    payload = withoutIssue(
      context,
      event,
      await eventBody(
        { context, claims: undefined, iss: undefined },
        event,
        WebhooksEvents.eventFacts(event),
        on,
      ),
    );
  } catch (error) {
    const why = "the event's body: " + CiDispatchOps.messageOf(error);
    if (!again(context, message, why, now))
      triggerFailed(context, message, why, now);
    return;
  }
  dispatch(
    context,
    "e" + String(event.seq),
    {
      event: on.event,
      sha,
      ref: refOf(context.entity),
      workflows,
      payload,
      headTitle: titleOf(payload),
      ...(message.after === undefined ? {} : { after: message.after }),
    },
    event.actor,
    message.act,
    now,
  );
}

/**
 * An issue's or a comment's workflows couldn't be started: one failed run says so, its actor's, as it would have
 * been. It stands for whichever listen, since it can't be re-run: the event is what starts them. Where none is known to, since the
 * branch's tip couldn't be read, there's one run for that tip and not one for every comment made meanwhile.
 */
function triggerFailed(
  context: Repo.Context,
  message: TriggerMessage,
  last: string,
  now: number,
): void {
  const { sql, entity } = context;
  const event = WebhooksOps.eventAt({ context }, message.seq);
  const actor = event?.actor ?? null;
  if (event === null || actor === null) return;
  const on = defaultEventOf(event);
  if (on === undefined) return;
  const paths = startedBy(context, event, on);
  const [only] = paths;
  const { learned } = CiDefaultSql.state(sql);
  const tip = tipOf(sql, entity);
  const sha = only === undefined ? tip : (learned ?? tip);
  if (sha === undefined) return;
  const path = CiRerun.WORKFLOWS_DIR;
  if (only === undefined && CiRunsSql.hasDefaultRunAt(sql, sha, path)) return;
  const body: Dispatch.Body = { event: on.event, sha, ref: refOf(entity) };
  const what =
    on.event === "workflow_run"
      ? "finished or started run (" + event.subject.id + ")"
      : (on.event === "issue_comment" ? "comment on #" : "change to #") +
        event.subject.id;
  const why =
    only === undefined
      ? `githost couldn't read the workflow files at this commit in 6 hours, so it can't say whether this ${what}, or anything on an issue or any run since, should have started one. Push to ${entity.defaultBranch} to have them read again.`
      : `The workflows this ${what} starts didn't start. githost tried for 6 hours. ${CiDispatchOps.againWords(body)}`;
  context.storage.transactionSync(() =>
    CiDispatchOps.notStarted(
      { context, claims: undefined, iss: undefined },
      {
        body,
        actorId: actor.accountId,
        actorOwnerId: actor.ownerId,
        act: message.act,
      },
      path,
      why + CiDispatchOps.lastWords(last),
      now,
    ),
  );
}

/**
 * A run's body, for a run that an issue started: named as its workflow is, and not after the issue. An issue deleted
 * for good takes its words from what it started (CiDispatchSql.forgetIssue), and nothing finds them further on.
 */
function withoutIssue(
  { sql }: Repo.Context,
  event: Events.Def,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const { workflow_run: run } = payload;
  if (
    typeof run !== "object" ||
    run === null ||
    !CiRunsSql.isOfIssue(sql, Number(event.subject.id))
  )
    return payload;
  const name: unknown = Reflect.get(run, "name");
  return { ...payload, workflow_run: { ...run, display_title: name } };
}

/** The issue's title, which its runs take, or that of the run that started them. */
function titleOf(payload: Record<string, unknown>): string | undefined {
  const { issue, workflow_run: run } = payload;
  const of = run ?? issue;
  if (typeof of !== "object" || of === null) return undefined;
  const title: unknown = Reflect.get(
    of,
    run === undefined ? "title" : "display_title",
  );
  return typeof title === "string"
    ? title.slice(0, CiDispatchOps.MAX_TITLE)
    : undefined;
}

function dispatch(
  context: Repo.Context,
  eventId: string | null,
  body: Dispatch.Body,
  by: Repo.Actor,
  act: Acts.Id,
  now: number,
): void {
  context.storage.transactionSync(() => {
    const made = CiDispatchSql.insert(
      context.sql,
      {
        dispatchId: crypto.randomUUID(),
        eventId,
        body,
        actorId: by.accountId,
        actorOwnerId: by.ownerId,
        act,
      },
      now,
      now,
    );
    if (made) CiDispatchOps.arm(context.sql, now);
  });
}

/**
 * ci/schedule: start what's due, at most SCHEDULE_BATCH, and queue the next. One transaction, no
 * subrequest. A run missed while the host slept is late, once, and never made up for twice.
 */
function fireDue(
  context: Repo.Context,
  message: ScheduleMessage,
  now: number,
): void {
  const { sql, entity } = context;
  context.storage.transactionSync(() => {
    const state = CiDefaultSql.state(sql);
    if (state.armed !== message.due) return;
    CiDefaultSql.setArmed(sql, null);
    if (!runsSchedules(entity)) return;
    const sha = tipOf(sql, entity);
    // Never used by anyone, as far as is known: its 60 days start now.
    CiDefaultSql.markActive(sql, state.activeAt ?? now);
    const idle =
      entity.visibility === "public" &&
      state.activeAt !== null &&
      state.activeAt < now - IDLE_MS;
    const due = CiDefaultSql.due(sql, now, SCHEDULE_BATCH);
    countItems(due.length);
    for (const s of due) {
      if (idle) {
        CiRunsSql.setWorkflowState(
          sql,
          s.path,
          "disabled_inactivity",
          null,
          now,
        );
        stop(sql, s.path);
        DefaultChecksOps.workflowOff(context, s.path, now);
        continue;
      }
      CiDefaultSql.setNext(sql, s, runAfter(s, s.nextAt ?? now, now));
      if (sha === undefined || s.actor === null) continue;
      dispatch(
        context,
        null,
        {
          event: "schedule",
          sha,
          ref: refOf(entity),
          workflows: [s.path],
          payload: { schedule: s.cron },
          headTitle:
            CiRunsSql.workflowAt(sql, entity.repoId, s.path)?.name ?? s.path,
        },
        s.actor,
        s.act,
        now,
      );
    }
    arm(sql);
  });
}

/**
 * A workflow turned on or off by hand: off, nothing starts it, and its runs can't be run again. On
 * counts as activity, so an idle repository's schedules get their 60 days again.
 */
function setEnabled(
  context: Repo.Context,
  path: string,
  enabled: boolean,
  by: Repo.Actor | null,
  now: number,
): void {
  const { sql } = context;
  CiRunsSql.setWorkflowState(
    sql,
    path,
    enabled ? "active" : "disabled_manually",
    by,
    now,
  );
  if (!enabled) {
    stop(sql, path);
    DefaultChecksOps.workflowOff(context, path, now);
    return;
  }
  CiDefaultSql.markActive(sql, now);
  start(sql, path, now);
  if (runsSchedules(context.entity)) arm(sql);
  // Its workflows not read here yet (a restored repository's, until a push): read now, so enabling
  // starts its schedules, as GitHub's does.
  if (CiDefaultSql.unread(sql, refOf(context.entity)) !== undefined)
    enqueue(sql, { type: "ci/learn" }, now);
}

export type { CiDefaultMessage as Message };
export {
  fireDue,
  forked,
  IDLE_MS,
  receiveLearn,
  receiveTrigger,
  recorded,
  SCHEDULE_BATCH,
  setEnabled,
};
