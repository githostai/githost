// CI dispatch: an event that can start workflows becomes a pending dispatch, in
// the transaction that records the event, and `ci/dispatch` plans what's due, at most DISPATCH_BATCH
// a step. Each is admitted at the payer's Tenant first, so a payer over its CI minutes starts
// nothing. The engine reads the workflow files at the commit and its planner says which of them the
// event starts, each with its jobs; those are the runs registered here, and each goes on by its own
// steps from there (ci-step-ops.ts). A dispatch that can't be planned yet is tried again with
// backoff, and fails at DISPATCH_HORIZON_MS. One that starts nothing ends, and nothing shows.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { isBuiltinBot } from "@githost/directory/read";
import { capPerms } from "@githost/lib/claims";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { countItems } from "@githost/lib/row-meter-part";
import { readWorkflows } from "./ci-checkout.ts";
import type * as Events from "../events/events.ts";
import type * as Issues from "../issues/issues.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as Pulls from "../pulls/pulls.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { pathsAllowed } from "../repo/path-gate.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Ci from "./ci.ts";
import type * as Dispatch from "./ci-dispatch.ts";
import type * as Plan from "@githost/engine/plan";
import * as CiCalledOps from "./ci-called-ops.ts";
import * as CiCancelOps from "./ci-cancel-ops.ts";
import * as CiConcurrencyOps from "./ci-concurrency-ops.ts";
import * as CiDefaultSql from "./ci-default-sql.ts";
import * as CiSecretsOps from "./ci-secrets-ops.ts";
import * as CiTargetOps from "./ci-target-ops.ts";
import * as CiDispatchSql from "./ci-dispatch-sql.ts";
import * as CiFollowOps from "./ci-follow-ops.ts";
import * as CiJobsOps from "./ci-jobs-ops.ts";
import type * as Plans from "./ci-plans.ts";
import * as CiPlansSql from "./ci-plans-sql.ts";
import { messageOf, readOnly, retryDelay } from "./ci-retry.ts";
import * as CiRerun from "./ci-rerun.ts";
import * as CiRunsSql from "./ci-runs-sql.ts";
import * as WatchesOnceArm from "../watches/watches-once-arm.ts";
import * as CiSql from "./ci-sql.ts";
import { writesHere } from "./ci-stop-ops.ts";
import { atLimit } from "../repo/over-limit.ts";
import { eventBody } from "../webhooks/webhooks-body.ts";
import * as WebhooksEvents from "../webhooks/webhooks-events.ts";
import * as WebhooksOps from "../webhooks/webhooks-ops.ts";

/**
 * Dispatches planned per step. Each is a Tenant admission, an engine read of its workflow files, a
 * pull's GitHub body named (eventBodyOf) and a planning call; for a fork's pull, whether its author
 * writes here, the loan of its head's packs and whom its held run tells, and for any other, the
 * default branch's files to compare its own with (ownFiles) and, where a file names `vars`, the
 * organization's; for one that calls other repositories' workflows, whose they are and the files
 * (CiCalledOps.read); with one logins read for them all (DISPATCH_COST). Few enough that an alarm has room
 * for a webhook's send beside them; a full batch arms the next step at once.
 */
const DISPATCH_BATCH = 2;
/**
 * The most jobs a step registers for one dispatch, a run with none counting as one. A run is never
 * split, so whoever reads one sees all of it: a run that would pass this waits for the next step.
 */
const STEP_JOBS = CiJobsOps.MAX_JOBS;
/** What a run costs to register besides its jobs, in jobs: its row has more indexes, and its counts. */
const RUN_ITEMS = 3;
/** What a run that can't start costs to register and fail, in jobs. */
const FAILED_RUN_ITEMS = 5;
/** The most a step registers, in jobs: a dispatch's, and every one of its 100 files a run of its own. */
const DISPATCH_ITEMS = DISPATCH_BATCH * (STEP_JOBS + FAILED_RUN_ITEMS * 100);
/** The most subrequests a ci/dispatch step makes. */
const DISPATCH_COST = 1 + DISPATCH_BATCH * (7 + CiCalledOps.READ_COST);
/** A dispatch nothing could plan for this long fails. */
const DISPATCH_HORIZON_MS = 6 * 3600_000;
/** What's shown when a commit's workflow files are past what the engine reads. */
const TOO_BIG =
  "The workflow files exceed what githost reads per commit (at most 100 files in .github/workflows, 512 KiB each, 4 MiB in all), so none of them ran. Remove or shrink some and push again.";
/** Where a run that no one file made is shown. */
const ZERO_OID = "0".repeat(40);
const OID = /^[0-9a-f]{40}$/;

/**
 * GitHub's `pull_request` action for one of Repo's events on a pull, when it has one: any of them
 * starts the workflows whose `types` name it (opened, synchronize and reopened by default), as on
 * GitHub. The same names its webhooks have (github-shapes' mapping).
 */
function pullActionOf(event: Events.Def): string | undefined {
  if (event.subject.kind !== "pull") return undefined;
  return (
    WebhooksEvents.githubEvents(event).find((w) => w.event === "pull_request")
      ?.action ?? undefined
  );
}

/** A title's most characters in a dispatch (the run's display title). */
const MAX_TITLE = 256;

/** How often a run's account is looked up again before it's taken to be gone. */
const NAME_TRIES = 3;

/**
 * The `pull_request` dispatch a pull event asks for, from the pull as it stands (read in the event's
 * transaction), or undefined. A head in another repository (a fork's) is marked `fork`: its jobs get
 * no secrets and read-only tokens, and, when its author can't write here, each run it registers
 * waits for a writer's approval (registerRun's hold).
 */
function pullDispatchFor(
  sql: Repo.Context["sql"],
  repoId: number,
  event: Events.Def,
): Dispatch.Body | undefined {
  const action = pullActionOf(event);
  if (action === undefined) return undefined;
  const number = Number(event.subject.id);
  if (!Number.isSafeInteger(number)) return undefined;
  const row = PullsSql.selectRow(sql, number);
  if (row === undefined) return undefined;
  const fork = row.headRepoId !== repoId;
  if (!OID.test(row.headOid)) return undefined;
  const title = IssuesSql.select(sql, repoId, number)?.title ?? "";
  const short = (r: string) => r.replace(/^refs\/heads\//, "");
  return {
    event: "pull_request",
    sha: row.headOid,
    // GitHub runs pull_request workflows at refs/pull/<n>/merge; githost runs the head, named so.
    ref: "refs/pull/" + String(number) + "/head",
    pr: {
      number,
      baseRef: short(row.baseRef),
      baseSha: OID.test(row.baseOid) ? row.baseOid : ZERO_OID,
      headRef:
        row.topic === null ? short(row.headRef) : Pulls.proposalRef(number),
      action,
      ...(fork ? { fork: true } : {}),
      ...(title === "" ? {} : { title: title.slice(0, MAX_TITLE) }),
    },
  };
}

/**
 * The `pull_request_target` dispatch a pull's `pull_request` dispatch has beside it, when the default
 * branch has a workflow that listens for it with this action, or isn't read yet: the default branch's
 * workflows at its tip, the repository's own run (its secrets, and the token its workflow asks for,
 * read-only without `permissions:`), whoever's pull it is. Its jobs never fetch a fork's head
 * (ci-checkout.ts), and a public repository holds it until an admin allows it (ci-target-ops.ts).
 */
function targetDispatchFor(
  sql: Repo.Context["sql"],
  repo: Pick<Repo.Val, "defaultBranch">,
  pull: Dispatch.Body,
): Dispatch.Body | undefined {
  const { pr } = pull;
  if (pr === undefined) return undefined;
  const ref = "refs/heads/" + repo.defaultBranch;
  const tip = RefsSql.select(sql, ref)?.oid;
  if (tip === undefined || !OID.test(tip)) return undefined;
  if (
    CiDefaultSql.unread(sql, ref) === undefined &&
    CiDefaultSql.listening(sql, "pull_request_target", pr.action ?? null)
      .length === 0
  )
    return undefined;
  return {
    event: "pull_request_target",
    sha: tip,
    ref,
    pr: { ...pr, headSha: pull.sha },
  };
}

/** Whether `body` is a pull_request_target's: the default branch's own run, for a pull. */
const isTarget = (body: Dispatch.Body): boolean =>
  body.event === "pull_request_target";

/** A draft release's types that start no workflow, as on GitHub. */
const DRAFT_QUIET: ReadonlySet<string> = new Set([
  "created",
  "edited",
  "deleted",
]);

/**
 * The `release` dispatches a release event asks for: one for each of GitHub's actions it is
 * (publishing is `published` and then `released` or `prereleased`), each at the release's tag as it
 * stands in the event's transaction, on the commit the tag names. None when the tag isn't there, and
 * none for a draft's created, edited or deleted, as on GitHub. The workflows are the tag commit's.
 */
function releaseDispatchesFor(
  sql: Repo.Context["sql"],
  event: Events.Def,
): Dispatch.Body[] {
  if (event.subject.kind !== "release") return [];
  const tag = event.payload["tag"];
  if (typeof tag !== "string") return [];
  const was = event.payload["was"];
  const draft =
    typeof was === "object" &&
    was !== null &&
    "draft" in was &&
    was.draft === true;
  const ref = "refs/tags/" + tag;
  const at = RefsSql.select(sql, ref);
  const sha = at?.peeled ?? at?.oid;
  if (sha === undefined || !OID.test(sha)) return [];
  return WebhooksEvents.githubEvents(event).flatMap((w) =>
    w.event === "release" &&
    w.action !== null &&
    !(draft && DRAFT_QUIET.has(w.action))
      ? [{ event: "release", sha, ref, action: w.action }]
      : [],
  );
}

/** A dispatch's event id: `e<seq>`, and `.<action>` for each of a release event's GitHub actions. */
const EVENT_ID = /^e(\d+)(?:\.[a-z_]+)?$/;

/** The stand-in job of a run waiting for approval: its one check, shown on the pull and the run. */
const APPROVAL_JOB = "(approval)";

/**
 * Whose approval dispatch `d`'s runs wait on: the pull's author, as it opened it, for a fork's pull
 * dispatch that isn't a re-run (a re-run or an approval is a writer's own act), else null. Whether
 * they can write here is asked (writesHere); nothing is asked for any other dispatch.
 */
function forkAuthorOf(
  sql: Repo.Context["sql"],
  d: Dispatch.Val,
): Acts.Def | null {
  const { pr } = d.body;
  // pull_request_target's runs are the repository's own: no approval, as on GitHub.
  if (pr?.fork !== true || d.body.rerun !== undefined || isTarget(d.body))
    return null;
  return ActsSql.select(sql, PullsSql.selectAct(sql, pr.number));
}

/** A fork's pull: its runs get no secret, and no variable of the organization's, approved or not. */
const fromFork = (
  body: Dispatch.Body,
): body is Dispatch.Body & { readonly pr: NonNullable<Dispatch.Body["pr"]> } =>
  body.pr?.fork === true && !isTarget(body);

/** Started by a run that had no secrets: it has none, and no variable of the organization's, whatever its file is. */
const underNone = (body: Dispatch.Body): boolean =>
  body.after !== undefined && body.after.noSecrets !== null;

/** Whether nothing of the organization's reaches `body`'s runs, whichever of their files asks. */
const outsiders = (body: Dispatch.Body): boolean =>
  fromFork(body) || underNone(body);

/** Which of a commit's workflow files run as the repository's own, with its secrets. */
interface Own {
  readonly paths: ReadonlySet<string>;
  /** A proposal's: it changes something whoever pushed it may not, so none of its files does. */
  readonly outside: boolean;
  /** Someone with no write here pushed it, through a pull request (Acts.Credential through): none does. */
  readonly through: boolean;
}

/**
 * The act that put `body`'s commit on the ref it runs at: a proposal's push, else the ref's; nobody's
 * when none is recorded there. Never who started the run: starting one doesn't vouch for its commit.
 */
function broughtBy(sql: Repo.Context["sql"], body: Dispatch.Body): Acts.Def {
  const { pr, sha } = body;
  if (pr !== undefined && pr.headRef === Pulls.proposalRef(pr.number))
    return PullsSql.selectHeadAct(sql, pr.number, sha) ?? Acts.nobody;
  const ref =
    pr === undefined || isTarget(body) ? body.ref : "refs/heads/" + pr.headRef;
  const pushed = RefsSql.selectPushAct(sql, ref, sha);
  if (pushed !== undefined) return pushed;
  // An annotated tag's log names the tag, and the run its commit.
  return RefsSql.select(sql, ref)?.peeled === sha
    ? RefsSql.lastMover(sql, ref)
    : Acts.nobody;
}

/**
 * What it takes to say which of `body`'s workflow files are the repository's own (ownFiles): null when
 * all of them are, or none, without asking. A fork's are never; the default branch's at its tip are,
 * and so are a merge queue group's, whose every change its enqueuer could land.
 */
interface Judged {
  readonly all: boolean;
  readonly may: (path: string) => boolean;
  /** It's a proposal, which a push limited to some folders isn't refused for leaving. */
  readonly beyond: boolean;
  /** What put it here came through a pull request elsewhere, by someone with no write here. */
  readonly through: boolean;
}

function judgedBy(context: Repo.Context, body: Dispatch.Body): Judged | null {
  const { sql, entity } = context;
  if (outsiders(body)) return null;
  const tip = RefsSql.select(sql, "refs/heads/" + entity.defaultBranch)?.oid;
  const act = broughtBy(sql, body);
  const scopes = Acts.pathScopesOf(act);
  return {
    all: body.sha === tip || CiDispatchSql.isGroupRef(body.ref),
    may: (path) => pathsAllowed(scopes, [path], true).ok,
    beyond:
      act.credential.paths.length > 0 &&
      body.pr?.headRef === Pulls.proposalRef(body.pr?.number ?? 0),
    through: act.credential.through !== undefined,
  };
}

/**
 * Which of `files` run with the repository's secrets: each that's the same as the default branch's
 * now, or that whoever pushed the commit could have changed, with the credential they pushed it with
 * (its act). So a push is never refused for a workflow file it holds, and one can't read a secret
 * through a file its pusher couldn't write, however it came to be there: an old commit of the default
 * branch, or one in the middle of someone's push. A proposal by someone held to some folders may
 * change files outside them, which its jobs would run: then none does. Nor does any of a commit that
 * someone with no write here pushed through a pull request (#800), even with its workflow files
 * unchanged: what they run may not be. At most 1 subrequest, the
 * default branch's files, when there's one to compare.
 */
async function ownFiles(
  context: Repo.Context,
  judged: Judged | null,
  files: Dispatch.Workflows["files"],
  changed: readonly string[] | null,
): Promise<Own> {
  const none = { paths: new Set<string>(), outside: false, through: false };
  if (judged === null) return none;
  const { may } = judged;
  if (judged.through && !judged.all) return { ...none, through: true };
  if (judged.all || (!judged.beyond && files.every((f) => may(f.path))))
    return { ...none, paths: new Set(files.map((f) => f.path)) };
  const ref = "refs/heads/" + context.entity.defaultBranch;
  const tip = RefsSql.select(context.sql, ref)?.oid;
  const found =
    tip === undefined
      ? undefined
      : await readWorkflows<Dispatch.Workflows>(context, {
          event: "push",
          sha: tip,
          ref,
        });
  if (found?.ok === false && found.status !== 404)
    throw new Error("the default branch's workflows couldn't be read");
  const main = new Map(
    found?.ok === true ? found.value.files.map((f) => [f.path, f.content]) : [],
  );
  const same = new Set(
    files.filter((f) => main.get(f.path) === f.content).map((f) => f.path),
  );
  if (
    judged.beyond &&
    (changed === null || changed.some((p) => !may(p) && !same.has(p)))
  )
    return { ...none, outside: true };
  return {
    ...none,
    paths: new Set(
      files.filter((f) => same.has(f.path) || may(f.path)).map((f) => f.path),
    ),
  };
}

/**
 * Why a run of `path` gets no secrets and a read-only token, in a sentence for its page; null when it
 * has the secrets and the token its workflow asks for. The one place this is settled, once for each
 * registration.
 *
 * `run`: the run it starts again, if any. One that needed approval stays as it was approved, without
 * secrets: its approver was told so. One that another run started has none where that one had none.
 */
function noSecretsWhy(
  body: Dispatch.Body,
  path: string,
  own: Own,
  run: Pick<Ci.RunVal, "approved"> | undefined,
): string | null {
  if (fromFork(body))
    return "Pull request #" + String(body.pr.number) + " comes from a fork";
  if (body.after !== undefined && body.after.noSecrets !== null)
    return body.after.noSecrets;
  if (run !== undefined && run.approved !== null)
    return "This run needed approval to start";
  if (own.paths.has(path)) return null;
  if (own.through)
    return "Whoever pushed the commit can't write to this repository: a pull request's author let its maintainers push to the branch";
  return own.outside
    ? "This proposal changes files whoever pushed it may not"
    : "Its workflow file isn't the default branch's, and whoever pushed the commit may not change workflows";
}

/** The dispatch an event asks for, or undefined when it can't start a workflow. Pure. */
function dispatchFor(event: Events.Def): Dispatch.Body | undefined {
  if (event.type !== "refs.pushed") return undefined;
  const p = event.payload;
  const ref = typeof p.ref === "string" ? p.ref : "";
  const after = typeof p.new === "string" ? p.new : "";
  // Branches and tags only (not refs/pull, refs/for, the merge queue's own refs); deletions run nothing.
  if (!/^refs\/(heads|tags)\//.test(ref)) return undefined;
  // The queue's own refs start theirs where the group is built (groupBuilt), not by an event.
  if (CiDispatchSql.isGroupRef(ref)) return undefined;
  if (!OID.test(after) || after === ZERO_OID) return undefined;
  // Past the push's first MAX_PUSH_WORKFLOWS refs (git-receive.ts pushFanout): an event, no run.
  if (p.workflowsSkipped === true) return undefined;
  // The engine found no workflow file at the new tip.
  if (p.workflows === false) return undefined;
  // A new ref has no `before`, as the runner reads it (github.event.before is then the zero oid).
  return typeof p.old === "string" && OID.test(p.old) && p.old !== ZERO_OID
    ? { event: "push", sha: after, ref, before: p.old }
    : { event: "push", sha: after, ref };
}

/**
 * Record the dispatch `event` asks for, if any, and arm ci/dispatch for now. Inside the transaction
 * that records the event (events/record.ts): local and synchronous. An event made for no one starts
 * nothing (no one to run it as).
 */
function recordDispatch(
  context: Pick<Repo.Context, "sql">,
  repo: Pick<Repo.Val, "repoId" | "defaultBranch">,
  event: Events.Def & { readonly seq: number },
  by: Events.By,
  now: number,
): void {
  // What a job's own token does starts no run, as on GitHub: a workflow can't set itself off;
  // nor does what a repository's mods do.
  if (event.actor === null || isBuiltinBot(event.actor.accountId)) return;
  const eventId = "e" + String(event.seq);
  const pull = pullDispatchFor(context.sql, repo.repoId, event);
  const target =
    pull === undefined ? undefined : targetDispatchFor(context.sql, repo, pull);
  // A pull's own workflows are its head's: none there, and only a target's, the default branch's, may run.
  const own = event.payload.workflows === false ? undefined : pull;
  const one = dispatchFor(event) ?? own;
  const asked =
    one !== undefined || pull !== undefined
      ? [
          ...(one === undefined ? [] : [{ eventId, body: one }]),
          ...(target === undefined
            ? []
            : [{ eventId: eventId + "." + target.event, body: target }]),
        ]
      : releaseDispatchesFor(context.sql, event).map((body) => ({
          eventId: eventId + "." + (body.action ?? ""),
          body,
        }));
  let made = false;
  for (const { eventId: id, body } of asked)
    made =
      CiDispatchSql.insert(
        context.sql,
        {
          dispatchId: crypto.randomUUID(),
          eventId: id,
          body,
          actorId: event.actor.accountId,
          actorOwnerId: event.actor.ownerId,
          act: by.act,
        },
        now,
        now,
      ) || made;
  if (made) armDispatch(context.sql, now);
}

/** A merge queue group: what its CI runs on. */
interface Group {
  /** Its ref, refs/heads/gh-readonly-queue/…. */
  readonly ref: string;
  readonly head: Repo.Oid;
  /** The full ref it lands on, and the commit it was built on (the tip, or the group ahead). */
  readonly baseRef: string;
  readonly baseSha: Repo.Oid;
}

/**
 * The merge queue built `group` (MergeQueueOps.built, in its transaction): its CI starts, as GitHub's
 * does, as its enqueuer. `push` for workflows that run on every branch, and `merge_group`
 * (checks_requested) for those that ask for it. Made here and not from a refs.pushed event: the
 * queue's refs have none, so the feed and the `push` webhook never show them.
 */
function groupBuilt(
  sql: Repo.Context["sql"],
  group: Group,
  by: Acts.Val,
  now: number,
): void {
  const at = { sha: group.head, ref: group.ref };
  const bodies: readonly Dispatch.Body[] = [
    { event: "push", ...at },
    {
      event: "merge_group",
      ...at,
      mergeGroup: { baseRef: group.baseRef, baseSha: group.baseSha },
    },
  ];
  for (const body of bodies)
    CiDispatchSql.insert(
      sql,
      {
        dispatchId: crypto.randomUUID(),
        eventId: null,
        body,
        actorId: by.accountId,
        actorOwnerId: by.ownerId,
        act: by.id,
      },
      now,
      now,
    );
  armDispatch(sql, now);
}

/** Why a dispatch ended with no run: nothing in it starts. */
const NOTHING_STARTS = "None of the commit's workflows start on this event";

/** Why a group's CI ended early. */
const GROUP_GONE =
  "its merge queue group is gone: rebuilt, removed from the queue, or merged";

/**
 * The group at `ref` is gone (rebuilt, removed or landed), in the transaction that drops its ref:
 * what it started ends cancelled. A dispatch with workflows still to register ends here; its runs are
 * cancelled as a person would (ci-cancel-ops.ts). SQL only, over the group's dispatches.
 */
function groupGone(access: Repo.ContextAccess, ref: string, now: number): void {
  const { sql } = access.context;
  for (const d of CiDispatchSql.selectGroup(sql, ref)) {
    if (d.state === "pending") {
      CiDispatchSql.markEnded(sql, d, "cancelled", GROUP_GONE);
      WatchesOnceArm.dispatchMoved(sql, d.body);
    }
    for (const runId of CiDispatchSql.selectOpenRuns(sql, d))
      CiCancelOps.cancelRun(access, runId, now, { kind: "group" });
  }
}

/**
 * Whether dispatch `d` is for a merge group whose ref no longer holds the commit it runs. Not a
 * re-run: someone asked for that one, whatever became of the group.
 */
function groupIsGone(sql: Repo.Context["sql"], d: Dispatch.Val): boolean {
  return (
    d.body.rerun === undefined &&
    CiDispatchSql.isGroupRef(d.body.ref) &&
    RefsSql.select(sql, d.body.ref)?.oid !== d.body.sha
  );
}

/** Queue ci/dispatch for `due`, in place of any waiting, unless one is queued for no later. */
function armDispatch(
  sql: Repo.Context["sql"],
  due: number,
  failing?: true | "still",
): void {
  if (CiDispatchSql.arm(sql, due))
    QueueSql.replace(
      sql,
      { type: "ci/dispatch" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due, failing },
    );
}

/**
 * One ci/dispatch step: plan what's due, at most DISPATCH_BATCH, and arm the next. Subrequests: one
 * directory read for the logins, then each dispatch's own (planOne).
 *
 * A dispatch with more than STEP_JOBS jobs takes several steps, and the ones after it wait. That order
 * isn't a promise: a dispatch that couldn't be planned is tried again later, and newer ones go ahead of
 * it meanwhile, so that one that keeps failing holds up no other. Its run gives way to a newer one's in
 * their concurrency group then (CiConcurrencyOps.acquireRun).
 */
async function sendDue(context: Repo.Context, now: number): Promise<void> {
  const { sql, ports, storage } = context;
  const access: Repo.ContextAccess = {
    context,
    claims: undefined,
    iss: undefined,
  };
  // Only the message the mark names goes on. Arming replaces the one waiting, but not one that threw
  // and is held: that one ends here if a sooner step has run since.
  const armed = CiDispatchSql.selectArmed(sql);
  if (armed !== null && armed > now) return;
  const due = storage.transactionSync(() => {
    CiDispatchSql.disarm(sql);
    return CiDispatchSql.selectDue(sql, now, DISPATCH_BATCH);
  });
  // Those a step before this one began.
  const begun = due.filter(
    (d) => CiDispatchSql.registeredPaths(sql, d).size > 0,
  );
  const live: Dispatch.Val[] = [];
  for (const d of due) {
    if (d.createdAt <= now - DISPATCH_HORIZON_MS)
      fail(access, d, now, "githost tried for 6 hours", d.error);
    else if (d.actorId === null) fail(access, d, now, "No one to run it as");
    else live.push(d);
  }
  // A step that tried none says nothing of whether the ones that failed would go now.
  let failing: true | "still" | undefined =
    live.length > 0 ? undefined : "still";
  if (live.length > 0) {
    const repo = context.entity;
    const ids = new Set([repo.ownerId]);
    for (const d of live) if (d.actorId !== null) ids.add(d.actorId);
    let logins: ReadonlyMap<number, string> | undefined;
    try {
      logins = await ports.directory.logins([...ids]);
    } catch (error) {
      failing = true;
      for (const d of live) retry(sql, d, now, "logins: " + messageOf(error));
    }
    if (logins !== undefined)
      for (const d of live) {
        const owner = logins.get(repo.ownerId);
        const actor = d.actorId === null ? undefined : logins.get(d.actorId);
        // The directory answered and doesn't know them: a moment's lag, or an account that's gone.
        if (
          owner !== undefined &&
          actor === undefined &&
          d.tries >= NAME_TRIES
        ) {
          fail(access, d, now, "The account it would run as doesn't exist");
          continue;
        }
        if (owner === undefined || actor === undefined) {
          retry(
            sql,
            d,
            now,
            "the repository's owner or the run's actor has no login",
          );
          continue;
        }
        try {
          const all = await planOne(
            access,
            d,
            { repo: owner + "/" + repo.name, actor },
            now,
          );
          if (!all) break;
        } catch (error) {
          failing = true;
          retry(sql, d, now, messageOf(error));
        }
      }
  }
  storage.transactionSync(() => {
    // One refused, failed, or found to start nothing records no event: its watchers look again.
    for (const d of due) WatchesOnceArm.dispatchMoved(sql, d.body);
    // The commit's required checks waited for the rest of it (CiSql.checkStates): look again.
    for (const d of begun)
      if (CiDispatchSql.select(sql, d)?.state !== "pending")
        MergeQueueOps.checksChanged(
          access,
          MergeQueuePath.domainPath,
          d.body.sha,
          null,
          now,
        );
    const next = CiDispatchSql.selectNextDue(sql);
    if (next !== null) armDispatch(sql, Math.max(next, now), failing);
  });
}

/**
 * A pull's or a release's dispatch's `github.event`: GitHub's `pull_request` or `release` body for
 * the event that made it, as its webhook has it (a pull's `merged`, `label`, `labels`, `draft`; the
 * release with its assets), shaped when it's planned. The planner still judges its workflows' `types`
 * against the action. Undefined for any other dispatch, a re-run, or an event no longer kept: the
 * planner then makes the short body it always has. 1 subrequest, the names.
 */
async function eventBodyOf(
  context: Repo.Context,
  d: Dispatch.Val,
): Promise<Record<string, unknown> | undefined> {
  // pull_request_target's body is its pull_request's, as GitHub's.
  const event = isTarget(d.body) ? "pull_request" : d.body.event;
  const action =
    event === "pull_request"
      ? d.body.pr?.action
      : event === "release"
        ? d.body.action
        : undefined;
  const seq = EVENT_ID.exec(d.eventId ?? "")?.[1];
  if (
    action === undefined ||
    d.body.rerun !== undefined ||
    d.body.payload !== undefined ||
    seq === undefined
  )
    return undefined;
  const access = { context, claims: undefined, iss: undefined };
  const ev = WebhooksOps.eventAt(access, Number(seq));
  if (ev === null) return undefined;
  return eventBody(access, ev, WebhooksEvents.eventFacts(ev), {
    event,
    action,
  });
}

/**
 * Plan one dispatch and register its runs. Subrequests, at most nine: the Tenant's admission, the
 * engine's read of the workflow files, a pull's or release's GitHub body named (eventBodyOf) and the
 * planner; for a fork's pull, whether its author writes here, the loan of its head's packs and whom its
 * held run tells; for any other, the default branch's files (ownFiles) and, when a file names `vars`, the
 * organization's variables (orgVarsFor); and what reading the workflows its runs call elsewhere takes (CiCalledOps.READ_COST).
 * A throw is tried again later.
 */
async function planOne(
  access: Repo.ContextAccess,
  d: Dispatch.Val,
  names: { readonly repo: string; readonly actor: string },
  now: number,
): Promise<boolean> {
  const { context } = access;
  const { sql, ports } = context;
  const { repoId, tenantId } = context.entity;
  const admitted = await ports.tenant.admitCi(tenantId, { repoId });
  // A deleted organization's repository starts nothing, and shows nothing it didn't start: nobody
  // can see it, and a restore starts its schedules again from their next time.
  if (!admitted.ok && admitted.reason === "org-deleted") {
    CiDispatchSql.markEnded(sql, d, "refused", admitted.message);
    return true;
  }
  /**
   * At a limit for the month: why this run may not start. Judged before it takes its concurrency group, so it
   * never stops one that's going. One whose every job runs on somebody's own computer starts.
   */
  const stops = (r: Plan.Run) =>
    admitted.ok || (r.jobs.length > 0 && r.jobs.every((j) => j.own === true))
      ? undefined
      : atLimit(admitted);
  const author = forkAuthorOf(sql, d);
  const forkWaits = author !== null && !(await writesHere(access, author));
  const asks = judgedBy(context, d.body);
  const found = await readWorkflows<Dispatch.Workflows>(context, d.body, {
    ...sinceOf(d.body),
    // What a proposal changes is asked whether a file's filters want it or not.
    ...(asks?.beyond === true ? { changes: true } : {}),
  });
  // Refused, it's never silent: each run it would have started shows, failed, saying why. Their
  // workflows are read and planned as for one admitted, and again on the next try when they can't be.
  if (!found.ok && !admitted.ok)
    throw new Error("the commit's workflows couldn't be read");
  if (!found.ok) {
    fail(
      access,
      d,
      now,
      "The commit's workflow files can't be read: " + found.message,
    );
    return true;
  }
  const { files, truncated, head, changed } = found.value;
  // A run started by hand names its one workflow, whose `on:` says whether it may be; a re-run's
  // starts whatever it says, and so do those an event judged here named (ci-default-ops.ts). A
  // disabled workflow starts nothing, a re-run's aside.
  const named = d.body.workflow;
  const judged = d.body.workflows;
  const off =
    d.body.rerun === undefined ? CiRunsSql.disabledPaths(sql) : new Set();
  const asked = files.filter(
    (f) =>
      (named === undefined || f.path === named) &&
      (judged === undefined || judged.includes(f.path)) &&
      !off.has(f.path),
  );
  // Every file, since one that starts may call any of the others.
  const own = await ownFiles(
    context,
    asks,
    asked.length > 0 ? files : [],
    changed,
  );
  let runs: readonly Plan.Run[];
  let orgVars: Plans.Run["orgVars"] = {};
  let others: Plan.Started["others"] = [];
  if (truncated) runs = [cantRun(CiRerun.WORKFLOWS_DIR, TOO_BIG)];
  else if (asked.length === 0) runs = [];
  else {
    if (
      !outsiders(d.body) &&
      files.some((f) => CiSecretsOps.namesVars(f.content))
    )
      orgVars = await CiSecretsOps.orgVarsFor(context);
    const payload = d.body.payload ?? (await eventBodyOf(context, d));
    const answer = await ports.planner.start({
      files: asked,
      event: {
        repo: names.repo,
        event: d.body.event,
        sha: d.body.sha,
        ref: d.body.ref,
        before: d.body.before,
        actor: names.actor,
        pr: d.body.pr,
        action: d.body.action,
        mergeGroup: d.body.mergeGroup,
        inputs: d.body.inputs,
        payload: payload as Plan.Event["payload"],
        vars: CiSecretsOps.varsOf(context, orgVars),
        runAttempt: attemptOf(sql, repoId, d.body),
        serverUrl: context.env.PUBLIC_ORIGIN.replace(/\/+$/, ""),
        defaultBranch: context.entity.defaultBranch,
      },
      commit: head,
      ...(d.body.rerun !== undefined && named !== undefined
        ? { only: [named] }
        : judged !== undefined
          ? { only: judged }
          : {}),
      changedRead: true,
      changed,
    });
    // A push to the default branch lists its other workflows too, as GitHub does, so one that only
    // runs by hand can be found before it has.
    if (
      d.body.event === "push" &&
      d.body.ref === "refs/heads/" + context.entity.defaultBranch
    )
      others = answer.ok?.others ?? [];
    runs = answer.ok?.runs ?? [
      cantRun(
        named ?? CiRerun.WORKFLOWS_DIR,
        answer.error ?? "It can't be planned",
      ),
    ];
  }
  // What its runs call in other repositories. One that isn't to start, or waits for approval, reads nothing.
  const elsewhere = !forkWaits
    ? await CiCalledOps.read(
        context,
        names.repo,
        runs.flatMap((r) =>
          r.error === undefined && stops(r) === undefined
            ? (r.calls ?? [])
            : [],
        ),
        d.body.rerun?.jobs === undefined
          ? []
          : (CiRunsSql.selectRun(sql, repoId, d.body.rerun.runId)?.called ??
              []),
        d.tries,
      )
    : new Map<string, CiCalledOps.Read>();
  if (
    !outsiders(d.body) &&
    [...elsewhere.values()].some(
      (f) => "content" in f && CiSecretsOps.namesVars(f.content),
    ) &&
    !files.some((f) => CiSecretsOps.namesVars(f.content))
  )
    orgVars = await CiSecretsOps.orgVarsFor(context);
  // Held in a public repository until an admin allows it: each run shows, failed, saying how.
  const held = isTarget(d.body) ? CiTargetOps.heldWhy(context) : null;
  if (held !== null) runs = runs.map((r) => ({ ...r, error: r.error ?? held }));
  const approvers =
    runs.some((r) => stops(r) === undefined) &&
    d.actorId !== null &&
    d.body.rerun === undefined &&
    forkWaits
      ? await ports.tenant.approvers(
          tenantId,
          repoId,
          authorOf(sql, d.body, {
            accountId: d.actorId,
            ownerId: d.actorOwnerId,
          }).accountId,
        )
      : [];
  const sources = new Map(files.map((f) => [f.path, f.content]));
  const at = Math.max(now, Date.now());
  return context.storage.transactionSync(() => {
    for (const f of others) CiRunsSql.registerWorkflow(sql, repoId, f, at);
    // Cancelled while it was planned: a merge group that went.
    if (CiDispatchSql.select(sql, d)?.state !== "pending") return true;
    if (groupIsGone(sql, d)) {
      CiDispatchSql.markEnded(sql, d, "cancelled", GROUP_GONE);
      return true;
    }
    // What the steps before this one registered isn't registered again.
    const done = CiDispatchSql.registeredPaths(sql, d);
    const rest = runs.filter((r) => !done.has(r.path));
    let made = done.size > 0;
    let jobs = 0;
    let refused: string | undefined;
    for (const r of rest) {
      const why = stops(r);
      if (why !== undefined) {
        countItems(FAILED_RUN_ITEMS);
        const run = insertQueued(
          context,
          d,
          { path: r.path, name: CiJobsOps.clip(r.name) },
          at,
        );
        if (run !== undefined) CiJobsOps.failRun(access, run.runId, why, at);
        refused = why.why;
        continue;
      }
      const starts = r.error === undefined && r.jobs.length <= STEP_JOBS;
      const its = !starts || forkWaits ? 1 : Math.max(r.jobs.length, 1);
      // Only this keeps it pending: what registers nothing (a disabled workflow) is passed over.
      if (jobs > 0 && jobs + its > STEP_JOBS) {
        CiDispatchSql.markPartly(sql, d);
        return false;
      }
      const registered = registerRun(
        access,
        d,
        r,
        sources,
        elsewhere,
        orgVars,
        own,
        { forkWaits, approvers },
        at,
      );
      if (!registered) continue;
      made = true;
      jobs += its;
      countItems(starts ? RUN_ITEMS + its : FAILED_RUN_ITEMS);
    }
    if (made) CiDispatchSql.markSent(sql, d, at);
    else if (refused !== undefined)
      CiDispatchSql.markEnded(sql, d, "refused", refused);
    else CiDispatchSql.markEnded(sql, d, "cancelled", NOTHING_STARTS);
    return true;
  });
}

/** Which attempt of its run this dispatch makes: a re-run's next, else the first. */
function attemptOf(
  sql: Repo.Context["sql"],
  repoId: number,
  { rerun }: Dispatch.Body,
): number {
  return rerun === undefined
    ? 1
    : (CiRunsSql.selectRun(sql, repoId, rerun.runId)?.attempt ?? 0) + 1;
}

/** What a run is made of when its file, or every file together, can't be planned. */
const cantRun = (path: string, error: string): Plan.Run => ({
  path,
  name: path === CiRerun.WORKFLOWS_DIR ? CiRerun.WORKFLOWS_NAME : path,
  error,
  github: {},
  inputs: {},
  jobs: [],
});

/** What the event changed is counted from: the push's old tip, or where a pull left its base. */
function sinceOf(body: Dispatch.Body): {
  readonly since?: string;
  readonly fork_point?: boolean;
} {
  if (body.pr !== undefined)
    return { since: body.pr.baseSha, fork_point: true };
  const since = body.mergeGroup?.baseSha ?? body.before;
  return since === undefined ? {} : { since };
}

/** A branch's name from its ref; null for anything else (a tag, a pull's ref). */
function branchOf(ref: string): string | null {
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null;
}

/**
 * A dispatch's run's head_branch: a push's branch, a pull's head branch (pull_request_target's is
 * the default branch it runs), or a tag's name for a run of a tag (a tag push's or a release's), as
 * GitHub's names it; else none.
 */
function headBranchOf(body: Dispatch.Body): string | null {
  if (body.pr !== undefined && !isTarget(body)) return body.pr.headRef;
  const named = /^refs\/(?:heads|tags)\/(.+)$/.exec(body.ref);
  return named?.[1] ?? null;
}

/**
 * A run as planned, its id and number where the planner, which plans before there are any, left its
 * marks (crates/workflow plan.rs RUN_ID, RUN_NUMBER): in its group, its jobs' names and matrices, and
 * its `github`. So `group: ${{ github.run_id }}` is a group of the run's own.
 */
function withRun(planned: Plan.Run, run: Ci.RunVal): Plan.Run {
  return JSON.parse(
    JSON.stringify(planned)
      .replaceAll("\u{e000}run_id\u{e000}", String(run.runId))
      .replaceAll("\u{e000}run_number\u{e000}", String(run.runNumber)),
  ) as Plan.Run;
}

/** The issue whose event made this dispatch (ci-default-ops.ts), a comment's too. */
function issueOf({ payload }: Dispatch.Body): number | undefined {
  const issue: unknown = payload?.["issue"];
  if (typeof issue !== "object" || issue === null) return undefined;
  const number: unknown = Reflect.get(issue, "number");
  return typeof number === "number" ? number : undefined;
}

/**
 * One of a dispatch's workflows starts: its run and its jobs, queued, with what the run goes on with
 * (ci_plans), in the dispatch's transaction. A re-run's is its run's next attempt. Whether there's
 * a run: a disabled workflow starts none.
 */
function registerRun(
  access: Repo.ContextAccess,
  d: Dispatch.Val,
  answer: Plan.Run,
  sources: ReadonlyMap<string, string>,
  elsewhere: ReadonlyMap<string, CiCalledOps.Read>,
  orgVars: Plans.Run["orgVars"],
  own: Own,
  approval: {
    readonly forkWaits: boolean;
    readonly approvers: readonly Repo.AccountId[];
  },
  now: number,
): boolean {
  const { context } = access;
  const { sql } = context;
  const { repoId } = context.entity;
  if (d.actorId === null) return false;
  const actor: Repo.Actor = { accountId: d.actorId, ownerId: d.actorOwnerId };
  const { rerun } = d.body;
  const last =
    rerun === undefined
      ? undefined
      : CiRunsSql.selectRun(sql, repoId, rerun.runId);
  if (rerun !== undefined && last === undefined) return false;
  const { after } = d.body;
  const source = sources.get(answer.path) ?? "";
  // The reusable workflows it calls: as its commit has them (one it hasn't is its caller's to say), or as
  // they were read elsewhere.
  const calls: Plan.CallFile[] = [];
  const called: Ci.CalledFrom[] = [];
  for (const path of answer.calls ?? []) {
    const content = sources.get(path);
    const read = elsewhere.get(path);
    if (content !== undefined) calls.push({ path, content });
    else if (read !== undefined && "why" in read)
      calls.push({ path, why: read.why });
    else if (read !== undefined) {
      calls.push({ path, content: read.content });
      called.push({ uses: path, commit: read.commit, here: read.here });
    }
  }
  // Its jobs run what its commit's files say, with its secrets: it has them only if each file may. One
  // elsewhere is its caller's choice, which is judged with the file that names it.
  const noSecrets =
    [answer.path, ...calls.map((f) => f.path).filter((p) => sources.has(p))]
      .map((path) => noSecretsWhy(d.body, path, own, last))
      .find((why) => why !== null) ?? null;
  const trusted = noSecrets === null;
  let run: Ci.RunVal;
  if (last === undefined) {
    const workflow = CiRunsSql.registerWorkflow(
      sql,
      repoId,
      { path: answer.path, name: CiJobsOps.clip(answer.name) },
      now,
    );
    if (workflow.state !== "active") return false;
    run = CiRunsSql.insertRun(
      sql,
      repoId,
      {
        workflowId: workflow.workflowId,
        title:
          d.body.pr?.title ??
          d.body.headTitle ??
          (answer.title === undefined ? null : CiJobsOps.clip(answer.title)),
        issue: issueOf(d.body),
        event: d.body.event,
        headOid: d.body.sha,
        headBranch: headBranchOf(d.body),
        actor,
        triggeringActor: actor,
        status: "queued",
        pulls: d.body.pr === undefined ? [] : [d.body.pr.number],
        act: d.act,
        noSecrets,
        after:
          after === undefined
            ? undefined
            : CiRunsSql.selectNamed(sql, after.runId, after.foreign),
      },
      now,
    );
  } else {
    const attempt = last.attempt + 1;
    CiRunsSql.startAttempt(
      sql,
      last.runId,
      attempt,
      { by: actor, act: d.act, noSecrets },
      now,
    );
    run = {
      ...last,
      noSecrets,
      attempt,
      triggeringActor: actor,
      status: "queued",
      conclusion: null,
      cancelRequested: false,
    };
  }
  const { runId, attempt } = run;
  const planned = withRun(answer, run);
  CiRunsSql.setCalled(sql, runId, called);
  CiDispatchSql.insertRegistration(sql, d, planned.path, runId, attempt, now);
  // A fork's waits unless its author writes here. A re-run doesn't: it's an approval, or follows one.
  if (last === undefined && approval.forkWaits) {
    holdRun(access, run, d.body, approval.approvers, now);
    return true;
  }
  const requested = CiJobsOps.recordRequested(context, run, now);
  const group = planned.concurrency;
  const error =
    planned.error ??
    (planned.jobs.length > CiJobsOps.MAX_JOBS
      ? "It has more than " + String(CiJobsOps.MAX_JOBS) + " jobs"
      : group === undefined
        ? null
        : CiConcurrencyOps.wrongGroup(group));
  if (error !== null) {
    CiJobsOps.failRun(access, runId, { title: "Not started", why: error }, now);
    return true;
  }
  const place =
    group === undefined || group.group.trim() === ""
      ? "running"
      : CiConcurrencyOps.acquireRun(access, d, runId, group, now);
  if (typeof place === "object" && "full" in place) {
    CiJobsOps.failRun(access, runId, place.full, now);
    return true;
  }
  CiPlansSql.putRun(sql, {
    runId,
    attempt,
    path: planned.path,
    source,
    github: isRecord(planned.github) ? planned.github : {},
    inputs: planned.inputs,
    orgVars: [source, ...calls.map((f) => ("why" in f ? "" : f.content))].some(
      (s) => CiSecretsOps.namesVars(s),
    )
      ? orgVars
      : {},
    // The branch a job's checkout stays on: a tag's, or a pull's, is checked out detached.
    branch:
      d.body.pr === undefined || isTarget(d.body) ? branchOf(d.body.ref) : null,
    trusted,
    held: place === "pending",
  });
  countItems(calls.length);
  CiPlansSql.putCalls(sql, runId, calls);
  let first = last === undefined;
  if (last === undefined)
    for (const job of planned.jobs)
      insertJob(
        context,
        run,
        { job, needs: keysOf(planned.jobs, job) },
        trusted,
        now,
      );
  else {
    // The approval it follows is over: its stand-in no longer stands for the commit's checks.
    const standIn = CiRunsSql.selectJobs(
      sql,
      context.entity.repoId,
      runId,
      last.attempt,
      0,
      2,
    );
    if (awaitsApproval(last, standIn)) {
      first = true;
      for (const check of standIn)
        CiSql.withdrawLatest(sql, check, APPROVAL_JOB);
    }
    insertRerunJobs(
      context,
      run,
      last,
      planned.jobs,
      rerun?.jobs,
      trusted,
      now,
    );
  }
  // As GitHub's, `requested` starts nothing when a run is run again. One just approved goes for the first time.
  if (first) CiFollowOps.moved(context, run, "requested", requested, now);
  if (typeof place === "object" && group !== undefined) {
    CiConcurrencyOps.giveWay(access, runId, group, place, now);
  } else CiPlansSql.armStep(sql, runId, now);
  return true;
}

const isRecord = (v: Plan.Json): v is Plan.JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The keys of the run's own jobs `job` needs: every one of a matrix's, and of a call's. */
const keysOf = (jobs: readonly Plan.Job[], job: Plan.Job): readonly string[] =>
  jobs.filter((j) => job.needs.includes(j.call?.via ?? j.id)).map((j) => j.key);

/** A job to make: what it needs, by key, and the result it carries over when it doesn't run again. */
interface NewJob {
  readonly job: Plan.Job;
  readonly needs: readonly string[];
  readonly carried?: {
    readonly check: Ci.CheckVal;
    readonly plan: Plans.Job | undefined;
  };
}

/** One job of `run`, queued, or over with the result it carries, and its plan. */
function insertJob(
  context: Repo.Context,
  run: Ci.RunVal,
  { job, needs, carried }: NewJob,
  trusted: boolean,
  now: number,
): void {
  const { sql } = context;
  const perms = capPerms(job.permissions);
  const check = CiSql.insertCheck(
    sql,
    context.entity.repoId,
    {
      kind: "job",
      headOid: run.headOid,
      headBranch: run.headBranch,
      name: CiJobsOps.clip(job.name),
      creator: run.triggeringActor,
      status: carried === undefined ? "queued" : "completed",
      conclusion: carried?.check.conclusion ?? null,
      detailsUrl: null,
      externalId: null,
      startedAt: carried?.check.startedAt ?? null,
      completedAt:
        carried === undefined ? null : (carried.check.completedAt ?? now),
      output: null,
      job: {
        runId: run.runId,
        suiteId: run.suiteId,
        attempt: run.attempt,
        key: job.key,
        needs,
        perms: trusted ? perms : readOnly(perms),
      },
    },
    now,
  );
  CiPlansSql.putJob(sql, {
    jobId: check.checkId,
    runId: run.runId,
    fileId: job.id,
    call: job.call,
    matrix: job.matrix,
    strategy: job.strategy,
    late: job.late,
    phase: carried === undefined ? "waiting" : "over",
    continues: carried?.plan?.continues ?? false,
    outputs: carried?.plan?.outputs ?? {},
  });
  if (carried === undefined) CiJobsOps.recordQueued(context, run, check, now);
  else CiRunsSql.carryJob(sql, check.checkId, carried.check.checkId);
}

/**
 * A re-run's jobs. With `asked` (keys of the last attempt's jobs), those run again and so does every
 * job that needs one; the rest carry their last result and outputs over. Without, all run again.
 * A matrix that was worked out from a job that isn't run again is as it was last time, and so is a
 * call of a reusable workflow, whose jobs run again each as they would in a run of their own.
 */
function insertRerunJobs(
  context: Repo.Context,
  run: Ci.RunVal,
  last: Ci.RunVal,
  planned: readonly Plan.Job[],
  asked: readonly string[] | undefined,
  trusted: boolean,
  now: number,
): void {
  const { sql, entity } = context;
  const plans = new Map(
    CiPlansSql.selectJobs(sql, run.runId).map((p) => [p.jobId, p]),
  );
  const before = CiRunsSql.selectJobs(
    sql,
    entity.repoId,
    run.runId,
    last.attempt,
    0,
    CiJobsOps.MAX_JOBS,
  ).map((check) => ({ check, plan: plans.get(check.checkId) }));
  const keys = new Set(asked);
  /** The file's jobs one of whose own was asked for, then those that need one, until none is added. */
  const again = new Set([
    ...planned.filter((j) => keys.has(j.key)).map((j) => j.id),
    ...before.flatMap(({ check, plan }) =>
      plan !== undefined && keys.has(check.key ?? "")
        ? [plan.call?.via ?? plan.fileId]
        : [],
    ),
  ]);
  const after = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const j of planned)
      if (
        !after.has(j.id) &&
        j.needs.some((n) => again.has(n) || after.has(n))
      ) {
        after.add(j.id);
        grew = true;
      }
  }
  const jobs = planned.flatMap((j): NewJob[] => {
    if (j.late && asked !== undefined && !after.has(j.id)) {
      const made = before.flatMap(({ check, plan }) =>
        plan !== undefined &&
        plan.call === undefined &&
        plan.fileId === j.id &&
        !plan.late
          ? [
              {
                job: {
                  ...j,
                  key: check.key ?? j.key,
                  name: check.name,
                  matrix: plan.matrix,
                  strategy: plan.strategy,
                  late: false,
                },
                needs: [],
              },
            ]
          : [],
      );
      const called = calledAgain(
        sql,
        before.filter(({ plan }) => plan?.call?.via === j.id),
        keys,
      );
      // A call that was skipped, or couldn't be made, is one job still, and carries over as one.
      if (made.length + called.length > 0) return [...made, ...called];
    }
    return [{ job: j, needs: [] }];
  });
  const all = jobs.map((n) => n.job);
  for (const n of jobs) {
    const { job } = n;
    const carried =
      n.carried ??
      (job.call !== undefined ||
      asked === undefined ||
      after.has(job.id) ||
      keys.has(job.key)
        ? undefined
        : before.find(({ check }) => check.key === job.key));
    insertJob(
      context,
      run,
      {
        job,
        needs: job.call === undefined ? keysOf(all, job) : n.needs,
        ...(carried === undefined ? {} : { carried }),
      },
      trusted,
      now,
    );
  }
}

/** A job of the last attempt. */
interface LastJob {
  readonly check: Ci.CheckVal;
  readonly plan: Plans.Job | undefined;
}

/**
 * The jobs of one calling job's calls in a re-run of the jobs keyed `keys`: those, and what needs
 * them within their call, again; the rest carried over. A matrix that needs one that runs again is
 * worked out again, since its values may be that job's outputs.
 */
function calledAgain(
  sql: Repo.Context["sql"],
  before: readonly LastJob[],
  keys: ReadonlySet<string>,
): NewJob[] {
  const keyOf = (j: LastJob): string => j.check.key ?? "";
  const after = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const j of before)
      if (
        !after.has(keyOf(j)) &&
        j.check.needs.some((n) => keys.has(n) || after.has(n))
      ) {
        after.add(keyOf(j));
        grew = true;
      }
  }
  /** The key a job goes by now: a matrix to be worked out again is one job until then. */
  const now = new Map(
    before.map((j) => {
      const { plan } = j;
      const whole =
        after.has(keyOf(j)) && Object.keys(plan?.matrix ?? {}).length > 0;
      return [
        keyOf(j),
        whole
          ? (plan?.call?.key ?? "") + " / " + (plan?.fileId ?? "")
          : keyOf(j),
      ];
    }),
  );
  const seen = new Set<string>();
  return before.flatMap((j): NewJob[] => {
    const { check, plan } = j;
    const was = keyOf(j);
    const key = now.get(was) ?? was;
    if (plan?.call === undefined || seen.has(key)) return [];
    seen.add(key);
    const whole = key !== was;
    return [
      {
        job: {
          id: plan.fileId,
          key,
          name: whole ? plan.call.name + " / " + plan.fileId : check.name,
          needs: [],
          permissions: {
            ...(CiRunsSql.selectJobPerms(sql, check.checkId) ??
              CiJobsOps.DEFAULT_JOB_PERMS),
          },
          matrix: whole ? {} : plan.matrix,
          strategy: whole ? {} : plan.strategy,
          late: whole || plan.late,
          call: plan.call,
        },
        needs: [...new Set(check.needs.map((n) => now.get(n) ?? n))],
        ...(keys.has(was) || after.has(was) ? {} : { carried: j }),
      },
    ];
  });
}

/** Whether `run`'s latest attempt is a hold: its one job the approval stand-in, action_required. */
function awaitsApproval(
  run: { readonly conclusion: string | null },
  jobs: readonly { readonly key: string | null }[],
): boolean {
  return (
    run.conclusion === "action_required" &&
    jobs.length > 0 &&
    jobs.every((j) => j.key === APPROVAL_JOB)
  );
}

/**
 * A run of a fork's pull whose author can't write here waits for a writer's approval: no jobs, nothing
 * started.
 * One stand-in check ("Approval required", completed, action_required) shows it on the pull and the
 * run; and the run reads completed and action_required. Approving it (CiControlOps.approve) makes its next attempt, through a re-run dispatch.
 */
function holdRun(
  access: Repo.ContextAccess,
  run: Ci.RunVal,
  body: Dispatch.Body,
  approvers: readonly Repo.AccountId[],
  now: number,
): void {
  const { context } = access;
  const { sql } = context;
  const repoId = context.entity.repoId;
  CiSql.insertCheck(
    sql,
    repoId,
    {
      kind: "job",
      headOid: run.headOid,
      headBranch: run.headBranch,
      name: "Approval required",
      creator: run.actor,
      status: "completed",
      conclusion: "action_required",
      detailsUrl: null,
      externalId: null,
      startedAt: now,
      completedAt: now,
      output: {
        title: "This run needs approval and hasn't started",
        summary:
          "Pull request #" +
          String(body.pr?.number) +
          " comes from a fork, and its author can't write to this repository." +
          " The run starts once someone who can write the whole repository approves it: Approve and run on its page or the pull request" +
          ", or POST /repos/{owner}/{repo}/actions/runs/" +
          String(run.runId) +
          "/approve.",
        text: null,
        annotations: 0,
        annotationsDropped: 0,
      },
      job: {
        runId: run.runId,
        suiteId: run.suiteId,
        attempt: 1,
        key: APPROVAL_JOB,
        needs: [],
        perms: null,
      },
    },
    now,
  );
  CiRunsSql.updateRunState(
    sql,
    run.runId,
    { status: "completed", conclusion: "action_required" },
    now,
  );
  CiRunsSql.setApprovers(sql, run.runId, approvers);
  CiJobsOps.recordRequested(
    context,
    { ...run, status: "completed", conclusion: "action_required" },
    now,
    { approvers, pull: askedOn(sql, body) },
  );
}

/** The pull request the approval of a run is asked on; null for the run itself. */
function askedOn(sql: Repo.Context["sql"], body: Dispatch.Body): number | null {
  return body.pr === undefined
    ? null
    : (IssuesSql.selectRow(sql, body.pr.number)?.number ?? null);
}

/** Whose change a run is of: its pull request's author, or else `actor`, who started it. */
function authorOf(
  sql: Repo.Context["sql"],
  { pr }: Pick<Dispatch.Body, "pr">,
  actor: Ci.RunVal["actor"],
): Ci.RunVal["actor"] {
  const issue =
    pr === undefined ? undefined : IssuesSql.selectRow(sql, pr.number);
  return issue === undefined
    ? actor
    : { accountId: issue.authorId, ownerId: issue.authorOwnerId };
}

/**
 * Is `acting` the change's author for approval's purposes: the author, an agent the author owns,
 * or an agent whose chain holds the author (its creator, or theirs). An agent's owner is not: a
 * person may approve their agent's run.
 */
function isAuthorSide(
  acting: Pick<Issues.Acting, "actor" | "act">,
  author: Repo.AccountId | null,
): boolean {
  if (author === null) return false;
  return (
    acting.actor.accountId === author ||
    acting.actor.ownerId === author ||
    acting.act.chain.includes(author)
  );
}

/**
 * A queued run of `workflow`, with no jobs, as the dispatch `d` would make it: for one that can't
 * start, to say why (ci-default-ops.ts). Undefined for one made for no one, or a disabled workflow.
 */
function insertQueued(
  context: Repo.Context,
  d: Pick<Dispatch.Def, "body" | "actorId" | "actorOwnerId" | "act">,
  workflow: { readonly path: string; readonly name: string | null },
  now: number,
): Ci.RunVal | undefined {
  const { sql } = context;
  const { repoId } = context.entity;
  if (d.actorId === null) return undefined;
  const actor: Repo.Actor = { accountId: d.actorId, ownerId: d.actorOwnerId };
  const { workflowId, state } = CiRunsSql.registerWorkflow(
    sql,
    repoId,
    {
      path: workflow.path,
      name:
        workflow.path === CiRerun.WORKFLOWS_DIR
          ? CiRerun.WORKFLOWS_NAME
          : (workflow.name ?? workflow.path),
    },
    now,
  );
  if (state !== "active") return undefined;
  return CiRunsSql.insertRun(
    sql,
    repoId,
    {
      workflowId,
      title: d.body.pr?.title ?? d.body.headTitle ?? null,
      issue: issueOf(d.body),
      event: d.body.event,
      headOid: d.body.sha,
      headBranch: headBranchOf(d.body),
      actor,
      triggeringActor: actor,
      status: "queued",
      pulls: d.body.pr === undefined ? [] : [d.body.pr.number],
      act: d.act,
      noSecrets: null,
      after:
        d.body.after === undefined
          ? undefined
          : CiRunsSql.selectNamed(
              sql,
              d.body.after.runId,
              d.body.after.foreign,
            ),
    },
    now,
  );
}

/** What starts `body`'s workflows now that githost has stopped trying. */
function againWords({ event, ref }: Dispatch.Body): string {
  if (event === "merge_group" || CiDispatchSql.isGroupRef(ref))
    return "Put the pull request in the merge queue again to start them.";
  switch (event) {
    case "push":
    case "pull_request":
    case "pull_request_target":
      return "Push again to start them.";
    case "issue_comment":
      return "Comment again to start them.";
    case "workflow_run":
      return "Run the workflow they wait for again to start them.";
    default:
      return "githost won't try them again by itself.";
  }
}

/**
 * Dispatch `d` can't be planned, for good. What asked for it is never left without a word: a failed run says
 * why and what starts it now. Each workflow it names has its own, which can be run again. Where the files name
 * them and couldn't be read, one run stands for them all. If some are registered already, their runs alone
 * would make the commit look finished, so one more says the rest didn't start.
 *
 * The merge gate doesn't see what a workflow never registered held: a required check of theirs stays waited
 * for, or, where one of its name passed, reads as passed. The failed run is what says so on the commit.
 * A re-run's own run says how it went (CiRunsSql.selectRun).
 */
function fail(
  access: Repo.ContextAccess,
  d: Dispatch.Val,
  now: number,
  why: string,
  /** The last try's error, for whoever wants it. */
  last: string | null = null,
): void {
  const { context } = access;
  const { sql, storage } = context;
  storage.transactionSync(() => {
    const done = CiDispatchSql.registeredPaths(sql, d);
    if (d.body.rerun === undefined) {
      const { workflow, workflows } = d.body;
      const named = workflow === undefined ? workflows : [workflow];
      if (named === undefined)
        notStarted(
          access,
          d,
          CiRerun.WORKFLOWS_DIR,
          (done.size > 0 ? CiRerun.UNSTARTED.rest : CiRerun.UNSTARTED.all) +
            why +
            ". " +
            againWords(d.body) +
            lastWords(last),
          now,
        );
      else
        for (const path of named) {
          if (done.has(path)) continue;
          const run = notStarted(
            access,
            d,
            path,
            "This workflow didn't start. " +
              why +
              ". Run it again to start it." +
              lastWords(last),
            now,
          );
          if (run !== undefined)
            CiDispatchSql.insertRegistration(
              sql,
              d,
              path,
              run.runId,
              run.attempt,
              now,
            );
        }
    }
    CiDispatchSql.markEnded(
      sql,
      d,
      "failed",
      why + (last === null ? "" : " (last: " + last + ")"),
    );
  });
}

/** The last error, on a line of its own after what somebody does about it. */
const lastWords = (error: string | null): string =>
  error === null ? "" : "\n\nThe last error: " + error;

/** A failed run at `path`, as `d` would have made it, saying `why` it didn't start. In its caller's transaction. */
function notStarted(
  access: Repo.ContextAccess,
  d: Pick<Dispatch.Def, "body" | "actorId" | "actorOwnerId" | "act">,
  path: string,
  why: string,
  now: number,
): Ci.RunVal | undefined {
  const { context } = access;
  countItems(FAILED_RUN_ITEMS);
  const run = insertQueued(
    context,
    d,
    {
      path,
      name:
        CiRunsSql.workflowAt(context.sql, context.entity.repoId, path)?.name ??
        null,
    },
    now,
  );
  if (run !== undefined)
    CiJobsOps.failRun(access, run.runId, { title: "Not started", why }, now);
  return run;
}

function retry(
  sql: Repo.Context["sql"],
  d: Dispatch.Val,
  now: number,
  error: string,
): void {
  CiDispatchSql.markRetry(sql, d, now + retryDelay(d.tries + 1), error);
}

export {
  DISPATCH_ITEMS,
  groupBuilt,
  groupGone,
  APPROVAL_JOB,
  awaitsApproval,
  askedOn,
  authorOf,
  isAuthorSide,
  DISPATCH_BATCH,
  DISPATCH_COST,
  DISPATCH_HORIZON_MS,
  MAX_TITLE,
  insertQueued,
  messageOf,
  retryDelay,
  dispatchFor,
  pullDispatchFor,
  recordDispatch as record,
  armDispatch as arm,
  sendDue,
  againWords,
  lastWords,
  notStarted,
};
