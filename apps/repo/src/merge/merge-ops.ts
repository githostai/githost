// The merge aspect's ops: the gate over the Domain's own rows, keeping mergeability current
// (merge/compute, coalesced per pull; merge-walk.ts looks at a moved base's pulls), auto-merge, and the
// merge box the pull page reads. The merge itself is MergePath, which runs `gate`
// before the engine and PullsOps.recordMerged after, and is what merge/auto calls.
//
// Like the issues and pulls ops, these take Acting built by actingOf from the route's can() answer,
// and decide inside one transaction.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { HttpError } from "@githost/lib/http-error";
import * as ForksSql from "../forks/forks-sql.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import {
  recordVersion,
  RESTORE_WINDOW_MS,
  sweepVersions,
} from "@githost/lib/versions";
import type * as Events from "../events/events.ts";
import * as RecordEvent from "../events/record.ts";
import * as IssuesOps from "../issues/issues-ops.ts";
import * as CiSql from "../ci/ci-sql.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import type * as Issues from "../issues/issues.ts";
import { strictest, type Strictest } from "../protection/protection-held.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import type * as Protection from "../protection/protection.ts";
import * as PullsBaseRead from "../pulls/pulls-base-read.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as Pulls from "../pulls/pulls.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import { covering } from "../repo/patterns.ts";
import { recorded } from "../repo/acting.ts";
import type * as Repo from "../repo/repo.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import {
  exempt,
  isBehind,
  judge,
  type GateVerdicts,
  type Verdict,
} from "./merge-gate.ts";
import * as MergeSql from "./merge-sql.ts";
import type * as Merge from "./merge.ts";

/** Pulls with auto-merge at one head that a check finishing reconsiders. */
const AUTO_AT_HEAD = 20;

function notFound(message: string): never {
  throw new HttpError({ status: 404, type: "not-found", message });
}

function forbidden(message: string): never {
  throw new HttpError({ status: 403, type: "forbidden", message });
}

function invalid(message: string): never {
  throw new HttpError({ status: 422, type: "validation", message });
}

function fullRef(ref: string): string {
  return ref.startsWith("refs/") ? ref : "refs/heads/" + ref;
}

function pullSubject(number: number): Events.Subject {
  return { kind: "pull", id: String(number) };
}

// ---- the gate ----

/** Every rule that covers `baseRef`, the most specific first, as can() matches. */
const covered = (
  sql: Repo.Context["sql"],
  baseRef: string,
): readonly Protection.Val[] =>
  covering(fullRef(baseRef), ProtectionSql.applied(sql));

/** covered()'s rules. */
const rulesOn = (
  sql: Repo.Context["sql"],
  baseRef: string,
): readonly Protection.Rule[] => covered(sql, baseRef).map((v) => v.rule);

/** What the rules that cover `baseRef` ask together, or null without one. */
const askedAt = (sql: Repo.Context["sql"], baseRef: string): Strictest | null =>
  strictest(rulesOn(sql, baseRef));

/** Who the gate is asked for, from can()'s answer for the pulls:merge action. */
function whoOf(
  acting: Issues.Acting | null,
  answer: CanAnswer | null,
  reviewers: Merge.Who["reviewers"],
): Merge.Who {
  return { acting, past: answer?.past ?? [], reviewers };
}

/** The gate for pull `number`: rows only, no subrequests. */
function gate(
  access: Repo.ContextAccess,
  who: Merge.Who,
  number: number,
  /** Asked as if this verdict had been given too, in place of its giver's own. */
  given?: Verdict,
): Merge.Gate {
  const { sql } = access.context;
  const pull =
    PullsSql.selectRow(sql, number) ??
    notFound("pull request " + String(number) + " not found");
  const issue =
    IssuesSql.selectRow(sql, number) ??
    notFound("pull request " + String(number) + " not found");
  const over = covered(sql, pull.baseRef);
  const tip = RefsSql.select(sql, fullRef(pull.baseRef))?.oid ?? null;
  const check = checkNow(sql, number, pull, tip);
  const opened = ActsSql.select(sql, pull.act);
  const { verdicts, verdictsCut } = withVerdict(verdictsOf(sql, number), given);
  const input = {
    number,
    pull: {
      author: issue.authorId,
      authorCountsAs: opened.roleFrom,
      runPeople: ActsSql.runPeopleOf(sql, opened),
      baseRef: pull.baseRef,
      head: pull.headOid,
      revision: pull.revision,
      draft: pull.draft !== 0,
    },
    tip,
    verdicts,
    verdictsCut,
    pusher: PullsSql.selectPusher(sql, number, pull.revision),
    unresolvedThreads: PullsSql.countUnresolvedThreads(sql, number),
    check,
    who,
    headGone: PullsSql.headGoneWhy(sql, access.context.entity.repoId, number),
  };
  // The rules' required contexts, each read exactly, and the other failing ones (CiSql).
  return judge(input, over, (asked) =>
    CiSql.checkStates(
      sql,
      pull.headOid,
      asked?.contexts ?? [],
      asked?.runner ?? [],
    ),
  );
}

/**
 * The gate's verdicts, at most PullsSql.MAX_VERDICTS reviewers'; past it, `verdictsCut` blocks the
 * merge rather than weighing part (a cut list could drop the review that requests changes).
 */
function verdictsOf(sql: Repo.Context["sql"], number: number): GateVerdicts {
  const all = PullsSql.selectVerdicts(sql, number);
  return {
    verdicts: all.slice(0, PullsSql.MAX_VERDICTS),
    verdictsCut: all.length > PullsSql.MAX_VERDICTS,
  };
}

/** `held` with `given` in place of its giver's latest. */
function withVerdict(
  held: GateVerdicts,
  given: Verdict | undefined,
): GateVerdicts {
  if (given === undefined) return held;
  const others = held.verdicts.filter((v) => v.authorId !== given.authorId);
  return { ...held, verdicts: [...others, given] };
}

// ---- mergeability ----

/**
 * Queue merge/compute for `number` unless one is queued already. `fresh`: something besides its head
 * and its base's tip changed (the rule, the base itself), so it computes whatever is stored.
 */
function requestCompute(
  access: Repo.ContextAccess,
  number: number,
  now: number,
  fresh = false,
): void {
  QueueSql.ensure(
    access.context.sql,
    { type: "merge/compute", number, ...(fresh ? { fresh } : {}) },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/** Base `baseRef`'s tip now; undefined when there's no such branch. */
function baseTip(
  sql: Repo.Context["sql"],
  baseRef: string,
): Repo.Oid | undefined {
  return RefsSql.select(sql, fullRef(baseRef))?.oid;
}

/** Whether `check` stood at the tip `walk` covered: made there, or looked at on the way and left. */
function stoodAt(check: Merge.Check, walk: Merge.Walk): boolean {
  return (
    walk.covered !== null &&
    (check.tip === walk.covered || check.at <= walk.began)
  );
}

/**
 * Pull `number`'s stored check, if it holds for its head and its base's tip now: made there, or the base
 * moved since in nothing it changes (merge-walk.ts). Then a fast-forward no longer is one: the base
 * has commits the head lacks, and a strict rule asks for them.
 */
function checkNow(
  sql: Repo.Context["sql"],
  number: number,
  pull: { readonly headOid: Repo.Oid; readonly baseRef: string },
  tip: Repo.Oid | null,
): Merge.Check | undefined {
  const check = MergeSql.selectCheck(sql, number);
  if (check === undefined || tip === null || check.head !== pull.headOid)
    return undefined;
  if (check.tip === tip) return check;
  const walk = MergeSql.selectWalk(sql, pull.baseRef);
  if (walk?.covered !== tip || !stoodAt(check, walk)) return undefined;
  const moved = (m: Merge.MethodState): Merge.MethodState =>
    m.state === "fast-forward" ? { ...m, state: "clean" } : m;
  const { merge, squash, rebase } = check.methods;
  return {
    ...check,
    tip,
    methods: {
      merge: moved(merge),
      squash: moved(squash),
      rebase: moved(rebase),
    },
  };
}

/**
 * A base branch moved from `from` (null: not known): its open pulls are walked (merge/base), and those
 * the move can have changed are computed again. A walk that hasn't started covers this move too, so a
 * busy branch has one waiting. A base no open pull is into queues nothing: one that opens later computes
 * itself.
 */
function baseMoved(
  access: Repo.ContextAccess,
  baseRef: string,
  from: Repo.Oid | null,
  now: number,
): void {
  const { sql } = access.context;
  if (MergeSql.selectOpenPage(sql, baseRef, 0, 1).length === 0) {
    MergeSql.deleteWalk(sql, baseRef);
    return;
  }
  MergeSql.beginWalks(sql, baseRef, from);
  QueueSql.ensure(
    sql,
    { type: "merge/base", baseRef },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/**
 * Whether pull `number`'s stored check holds for its head and its base's tip, and the pull shows it: of
 * several computes queued by several pushes, all but the first find nothing to do. A head that moved
 * and came back lost its size (PullsSql.update), so it's computed again.
 */
function isComputed(access: Repo.ContextAccess, number: number): boolean {
  const { sql } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  return (
    pull !== undefined &&
    checkNow(sql, number, pull, baseTip(sql, pull.baseRef) ?? null) !==
      undefined &&
    pull.mergeable !== "unknown" &&
    pull.changedFiles !== null
  );
}

/** What merge/compute asks the engine for pull `number`, or null when it's closed or merged. */
function computeParams(
  access: Repo.ContextAccess,
  number: number,
): {
  readonly head: Repo.Oid;
  readonly tip: Repo.Oid;
  readonly owners: boolean;
  /** The head is a fork's, not stored here: the engine counts what a merge would carry. */
  readonly carry: boolean;
} | null {
  const { sql } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  const issue = IssuesSql.selectRow(sql, number);
  if (pull === undefined || issue === undefined || issue.state !== "open")
    return null;
  const tip = RefsSql.select(sql, fullRef(pull.baseRef))?.oid;
  if (tip === undefined) return null;
  return {
    head: pull.headOid,
    tip,
    // Always: the pull shows its code owners and asks them to review (docs/api/pulls.md "Code
    // owners"), whether or not the base's rule requires their approval.
    owners: true,
    carry:
      pull.headRepoId !== access.context.entity.repoId &&
      !ForksSql.holdsHead(sql, number, pull.headOid),
  };
}

/**
 * Record what the engine computed for (head, tip): the check, and the pull's facts. A head that
 * moved meanwhile is ignored (its own compute is queued). A clean result reconsiders auto-merge.
 */
function recordCheck(
  access: Repo.ContextAccess,
  number: number,
  check: Merge.Check,
  size: {
    /** Null when the engine stopped counting them (too far from the base). */
    readonly commits: number | null;
    readonly files: number;
    readonly additions: number;
    readonly deletions: number;
  } | null,
  /** The base already holds the head: the commit along its first parents that brought it (the engine's). */
  landing?: Repo.Oid,
): boolean {
  const { context } = access;
  const pull = context.storage.transactionSync(() => {
    const row = PullsSql.selectRow(context.sql, number);
    if (row === undefined || row.headOid !== check.head) return undefined;
    // The base may have moved during the engine call too: its own compute is queued then.
    const tip = RefsSql.select(context.sql, fullRef(row.baseRef))?.oid;
    if (tip !== check.tip) return undefined;
    MergeSql.putCheck(context.sql, number, check);
    return row;
  });
  if (pull === undefined) return false;
  // The base holds every commit of the head: merged by a push, it keeps the size it merged with (a
  // count now would read "+0 −0 · 0 files" ever after, design-head's #68), not this one's zeros.
  const reached = size?.commits === 0;
  const pushed =
    reached &&
    (pull.mergedAt !== null || mergedByPush(access, number, check, landing));
  const merge = check.methods.merge.state;
  const rebase = check.methods.rebase.state;
  PullsOps.recordFacts(
    access,
    number,
    {
      head: check.head,
      mergeable:
        merge === "conflict"
          ? "conflicting"
          : merge === "unavailable"
            ? "unknown"
            : "clean",
      rebaseable: rebase === "unavailable" ? null : rebase !== "conflict",
      // A refusal counts nothing: what's known of this head stays (PullsSql.update forgets the
      // counts whenever the head or base changes).
      commits: size === null || pushed ? pull.commits : size.commits,
      additions: pushed ? pull.additions : (size?.additions ?? pull.additions),
      deletions: pushed ? pull.deletions : (size?.deletions ?? pull.deletions),
      changedFiles: pushed
        ? pull.changedFiles
        : (size?.files ?? pull.changedFiles),
    },
    check.at,
  );
  if (pushed) return true;
  if (MergeSql.selectAutoMerge(context.sql, number) !== null)
    requestAttempt(access, number, check.at);
  return true;
}

/**
 * The base already holds every commit of the head (the engine counted none to carry): someone pushed
 * it there themselves (a fast-forward, a merge made elsewhere, land.ts), or force-pushed the head to a
 * commit the base has. The pull is merged, as GitHub marks it, by whoever's push made the head
 * reachable, the later of the base's last move and the head's, at that push's time. Only while the
 * head and the base are still what was computed, in one transaction. False, and the pull stays open,
 * when they moved, when that push came before the pull was opened, or when githost made it for nobody.
 */
function mergedByPush(
  access: Repo.ContextAccess,
  number: number,
  check: Merge.Check,
  landing: Repo.Oid | undefined,
): boolean {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const sql = context.sql;
    const pull = PullsSql.selectRow(sql, number);
    const issue = IssuesSql.selectRow(sql, number);
    if (pull === undefined || issue === undefined || issue.state !== "open")
      return false;
    if (pull.headOid !== check.head || pull.mergedAt !== null) return false;
    const base = fullRef(pull.baseRef);
    if (RefsSql.select(sql, base)?.oid !== check.tip) return false;
    const baseMove = RefsSql.selectLastMove(sql, base, check.tip);
    // A fork's head moves in its own repository's log, not this one's.
    const headMove =
      pull.headRepoId === context.entity.repoId
        ? RefsSql.selectLastMove(sql, fullRef(pull.headRef), check.head)
        : undefined;
    const move =
      headMove !== undefined &&
      (baseMove === undefined || headMove.seq > baseMove.seq)
        ? headMove
        : baseMove;
    // Opened already reachable (no push since made it so), or moved by githost for nobody.
    const openedAt =
      PullsSql.selectOpenedHereAt(sql, number) ?? issue.createdAt;
    if (move === undefined || move.at < openedAt) return false;
    const by = move.by;
    if (by === undefined) return false;
    const acting: Issues.Acting = recorded({
      actor: by,
      // It pushed here, so it could write; what it is here otherwise isn't asked.
      role: "write",
      relation:
        by.accountId === context.entity.ownerId ? "owner" : "collaborator",
      act: ActsSql.select(sql, move.act),
    });
    // A push to the base brought them, whether or not it skipped a rule (`bypass`), and whichever
    // came last when one push moved both the head and the base (the same time). Anything else that
    // did (another pull's merge, a head moved to what the base already had) reads as a merge does.
    const pushed =
      baseMove !== undefined &&
      baseMove.at === move.at &&
      (baseMove.reason === "push" || baseMove.reason === "bypass");
    PullsOps.recordMerged(
      access,
      acting,
      number,
      {
        at: move.at,
        by,
        // The commit that brought the head (a merge made elsewhere, or the head itself), not whatever
        // the base moved on to in the same push (#536); the tip when the engine didn't say.
        oid: landing ?? check.tip,
        method: pushed ? "push" : "merge",
      },
      null,
      // Another pull's merge brought them: nobody said anything of this one.
      // Judged by the base's last move: a push made after that merge, before this check, still reads as a push of them.
      { what: pushed ? "merged" : "landed" },
    );
    merged(access, number);
    return true;
  });
}

// ---- what the pulls' routes and MergePath call, inside their cause's transaction ----

/**
 * A pull opened, reopened or rebased onto `baseRef`: listed under its base, and computed. A check it has
 * goes: it was made for another base, or for one no walk kept it up with.
 */
function opened(
  access: Repo.ContextAccess,
  number: number,
  baseRef: string,
  now: number,
): void {
  MergeSql.deleteCheck(access.context.sql, number);
  MergeSql.putOpen(access.context.sql, number, baseRef);
  requestCompute(access, number, now, true);
}

/** A pull closed: its auto-merge is turned off (githost's, so actor null) and it leaves the list. */
function closed(access: Repo.ContextAccess, number: number, now: number): void {
  access.context.storage.transactionSync(() => {
    disableAutoMerge(access, null, number, "the pull request was closed", now);
    MergeSql.deleteOpen(access.context.sql, number);
  });
}

/**
 * MergePath's apply, in its transaction, after recordMerged: the pull's auto-merge row (its job is
 * done, so no event) and its listing go.
 */
function merged(access: Repo.ContextAccess, number: number): void {
  MergeSql.deleteAutoMerge(access.context.sql, number);
  MergeSql.deleteOpen(access.context.sql, number);
}

/**
 * The push path's head move, in one transaction: the pull's new revision (PullsOps.moveHead), its
 * compute, and its auto-merge turned off when whoever pushed couldn't have landed it themselves
 * (GitHub's rule: someone without write access here), so nobody's commits ride another's merge past
 * what they may do. Ours besides: someone held to branches that leave the base out, and a proposal
 * that changes files its pusher may not. Its enabler's own push keeps it, since the merge asks what
 * they may do again.
 */
function headMoved(
  access: Repo.ContextAccess,
  by: Issues.Acting | null,
  move: PullsOps.HeadMove,
  now: number,
): void {
  access.context.storage.transactionSync(() => {
    PullsOps.moveHead(access, by, move, now);
    requestCompute(access, move.number, now);
    const auto = MergeSql.selectAutoMerge(access.context.sql, move.number);
    const pull = PullsSql.selectRow(access.context.sql, move.number);
    if (
      pull !== undefined &&
      auto !== null &&
      by?.actor.accountId !== auto.enabledBy.accountId &&
      !(
        by !== null &&
        IssuesOps.atLeast(by, "write") &&
        !move.pastPaths &&
        PullsOps.mayJudge(by, pull.baseRef)
      )
    )
      disableAutoMerge(
        access,
        null,
        move.number,
        "new commits were pushed by someone who can't merge it",
        now,
      );
  });
}

/** A review, a dismissal, a thread's resolution or a draft marked ready may have made pull `number` mergeable. */
function reconsider(
  access: Repo.ContextAccess,
  number: number,
  now: number,
): void {
  if (MergeSql.selectAutoMerge(access.context.sql, number) !== null)
    requestAttempt(access, number, now);
}

/** A Repo event about pull `number`, by whoever did it or by githost itself (null). */
function emitFor(
  access: Repo.ContextAccess,
  by: Pick<Issues.Acting, "actor" | "act"> | null,
  type: Events.Type,
  number: number,
  payload: { readonly [key: string]: Events.Json },
  now: number,
): void {
  RecordEvent.event(
    access.context,
    {
      type,
      actor: by?.actor ?? null,
      subject: pullSubject(number),
      payload,
    },
    now,
    {
      act: by === null ? Acts.NOBODY : ActsSql.put(access.context.sql, by.act),
    },
  );
}

// ---- auto-merge ----

/** Queue merge/auto for `number` unless one is queued already. */
function requestAttempt(
  access: Repo.ContextAccess,
  number: number,
  now: number,
): void {
  const { sql } = access.context;
  if (MergeSql.markAttempt(sql, number, now))
    QueueSql.enqueue(
      sql,
      { type: "merge/auto", number },
      { priority: Queue.PRIORITY_BACKGROUND },
    );
}

/**
 * A check changed at `head`: the pulls with auto-merge there are reconsidered, and the open pulls
 * there have their waiting-on refreshed (a failing required check waits on the author).
 */
function checksChanged(
  access: Repo.ContextAccess,
  head: Repo.Oid,
  now: number,
): void {
  for (const n of MergeSql.selectAutoMergeAtHead(
    access.context.sql,
    head,
    AUTO_AT_HEAD,
  ))
    requestAttempt(access, n, now);
  PullsOps.checksChanged(access, head, now);
}

/** Keep auto-merge's prior setting for `number` (null when it was off), and arm the sweep. */
function keep(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  prior: Pulls.AutoMerge | null,
  reason: string,
  now: number,
): void {
  const { sql } = access.context;
  const kept = recordVersion(sql, MergeSql.VERSIONS_TABLE, {
    thingId: "pull/" + String(number) + "/automerge",
    prior: JSON.stringify(prior),
    actor: acting?.actor.accountId,
    reason,
    at: now,
  });
  StoredSql.addStoredBytes(sql, kept.bytes);
  const due = now + RESTORE_WINDOW_MS;
  if (MergeSql.armSweep(sql, due))
    QueueSql.enqueue(
      sql,
      { type: "merge/sweep" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
    );
}

function timeline(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  data: Issues.EventData,
  type: Events.Type,
  now: number,
): void {
  IssuesSql.insertEvent(
    access.context.sql,
    number,
    acting?.actor ?? null,
    data,
    now,
  );
  IssuesOps.emit(access, acting, type, pullSubject(number), { ...data }, now);
}

/**
 * PUT /pulls/:n/auto-merge: merge as `acting` once the gate clears. The repository must allow it,
 * the pull be open, and `acting` able to merge (write, which the route's can() checked).
 */
function enableAutoMerge(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  enable: Merge.AutoMergeEnable,
  now: number,
): Pulls.AutoMerge {
  const { context } = access;
  if (!context.entity.settings.allowAutoMerge)
    invalid(
      "auto-merge is turned off for this repository: whoever maintains or administers it can turn it on, with allow_auto_merge set to true (PATCH /api/v3/repos/{owner}/{repo})",
    );
  if (!IssuesOps.atLeast(acting, "write"))
    forbidden("auto-merge needs write access");
  const auto: Pulls.AutoMerge = {
    enabledBy: acting.actor,
    enabledAt: now,
    method: enable.method,
    commitTitle: enable.commitTitle ?? null,
    commitMessage: enable.commitMessage ?? null,
  };
  context.storage.transactionSync(() => {
    const pull =
      PullsSql.selectRow(context.sql, number) ??
      notFound("pull request " + String(number) + " not found");
    const issue = IssuesSql.selectRow(context.sql, number);
    if (issue?.state !== "open" || pull.mergedAt !== null)
      invalid("this pull request is closed");
    // It lands by the rule, whoever turned it on; through a queue, by the queue's own method.
    const refused =
      askedAt(context.sql, pull.baseRef)?.mergeQueue != null
        ? null
        : methodRefused(access, pull.baseRef, enable.method, () => false);
    if (refused !== null) invalid(refused);
    const prior = MergeSql.selectAutoMerge(context.sql, number);
    keep(access, acting, number, prior, "enable", now);
    MergeSql.putAutoMerge(context.sql, number, auto, acting.act, now);
    timeline(
      access,
      acting,
      number,
      { event: "auto_merge_enabled", reason: null },
      "merge.auto_merge_enabled",
      now,
    );
    IssuesSql.update(context.sql, { number, updatedAt: now });
    requestAttempt(access, number, now);
  });
  return auto;
}

/**
 * Whether turning pull `number`'s auto-merge off is `acting`'s own to do: it's off, or they enabled
 * it, or the pull is theirs. Anyone else needs to be able to merge into its base,
 * which the route asks can() (`mayMerge`).
 */
function autoMergeIsTheirs(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
): boolean {
  const { sql } = access.context;
  const prior = MergeSql.selectAutoMerge(sql, number);
  const me = acting.actor.accountId;
  return (
    prior === null ||
    prior.enabledBy.accountId === me ||
    IssuesSql.selectRow(sql, number)?.authorId === me
  );
}

/**
 * DELETE /pulls/:n/auto-merge, or githost turning it off (`acting` null: the head moved under a
 * rule that dismisses, the pull closed, or its enabler was retired, `handedFrom`). Kept as a
 * version, so the page can offer it back. A no-op when it's off. A person turns it off when it's
 * theirs (autoMergeIsTheirs) or when they may merge (`mayMerge`, can()'s pulls:merge on the base).
 */
function disableAutoMerge(
  access: Repo.ContextAccess,
  acting: Issues.Acting | null,
  number: number,
  reason: string | null,
  now: number,
  mayMerge = false,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const prior = MergeSql.selectAutoMerge(context.sql, number);
    if (prior === null) return;
    if (
      acting !== null &&
      !mayMerge &&
      !autoMergeIsTheirs(access, acting, number)
    )
      forbidden(
        "only who enabled auto-merge, the author, or someone who may merge turns it off",
      );
    keep(access, acting, number, prior, "disable", now);
    MergeSql.deleteAutoMerge(context.sql, number);
    timeline(
      access,
      acting,
      number,
      { event: "auto_merge_disabled", reason },
      "merge.auto_merge_disabled",
      now,
    );
    IssuesSql.update(context.sql, { number, updatedAt: now });
  });
}

/**
 * Pull `number`'s auto-merge goes off because the agent that turned it on was stopped, and the agent
 * is told: it hears when it starts again, and it isn't turned back on then. A no-op when it's off.
 */
function standDownAutoMerge(
  access: Repo.ContextAccess,
  number: number,
  stopped: Issues.StoppedAgent,
  now: number,
): void {
  const { context } = access;
  context.storage.transactionSync(() => {
    const prior = MergeSql.selectAutoMerge(context.sql, number);
    if (prior === null) return;
    keep(access, null, number, prior, "stopped", now);
    MergeSql.deleteAutoMerge(context.sql, number);
    const data: Issues.EventData = {
      event: "auto_merge_disabled",
      reason: "the agent that turned it on was stopped",
      stopped,
    };
    IssuesSql.insertEvent(context.sql, number, null, data, now);
    emitFor(
      access,
      null,
      "merge.auto_merge_disabled",
      number,
      { ...data, tell: tellStopped(stopped) },
      now,
    );
    IssuesSql.update(context.sql, { number, updatedAt: now });
  });
}

/** Whom an event a stop made tells (notify): the agent, unless it's revoked or retired for good. */
function tellStopped(stopped: Issues.StoppedAgent): Events.Json {
  return stopped.by === null
    ? []
    : [{ accountId: stopped.accountId, reason: "state_change" }];
}

/** Auto-merge can't land it (a push hook, the enabler's path grants, or a method that's no longer taken): it's turned off, with why. */
function autoMergeRefused(
  access: Repo.ContextAccess,
  number: number,
  refusal: Merge.Refusal,
  now: number,
): void {
  const reason =
    refusal.refused !== "hooks"
      ? refusal.reason
      : refusal.lines.length === 0
        ? null
        : refusal.lines.join("\n");
  const { context } = access;
  context.storage.transactionSync(() => {
    const prior = MergeSql.selectAutoMerge(context.sql, number);
    if (prior === null) return;
    keep(access, null, number, prior, "refused", now);
    MergeSql.deleteAutoMerge(context.sql, number);
    timeline(
      access,
      null,
      number,
      {
        event: "auto_merge_refused",
        reason,
      },
      "merge.auto_merge_refused",
      now,
    );
  });
}

/**
 * merge/auto's question: is pull `number` ready to merge as its auto-merge's enabler now? The
 * enabler's role is MergePath's to ask can() for; this asks the gate with no bypass (auto-merge
 * waits for the rule, as GitHub's does), so only `you`-scoped blockers of the enabler are left
 * to MergePath. Clears the attempt mark first, so a cause meanwhile queues another. Where its check
 * isn't for the base's tip (turned on while the base's walk is under way), it asks for one, which
 * tries it again.
 */
function attemptDue(
  access: Repo.ContextAccess,
  number: number,
  reviewers: Merge.Reviewers,
): { readonly auto: Pulls.AutoMerge; readonly gate: Merge.Gate } | null {
  const { sql } = access.context;
  MergeSql.clearAttempt(sql, number);
  const auto = MergeSql.selectAutoMerge(sql, number);
  if (auto === null) return null;
  ensureChecked(access, number);
  const g = gate(access, { acting: null, past: [], reviewers }, number);
  return isReady(g) ? { auto, gate: g } : null;
}

/** Nothing of the pull's own is in the way of its auto-merge. */
const isReady = (g: Merge.Gate): boolean =>
  g.mergeableState === "clean" || g.mergeableState === "unstable";

/** Whether `who`'s approval, given now, is all that pull `number`'s auto-merge waits for (Merge.MergeBox.approvalMerges). */
function approvalMerges(
  access: Repo.ContextAccess,
  who: Merge.Who,
  teams: readonly number[],
  number: number,
): boolean {
  const { sql } = access.context;
  const { acting } = who;
  const pull = PullsSql.selectRow(sql, number);
  const issue = IssuesSql.selectRow(sql, number);
  if (
    acting === null ||
    pull === undefined ||
    issue?.state !== "open" ||
    MergeSql.selectAutoMerge(sql, number) === null ||
    !IssuesOps.atLeast(acting, "write") ||
    !PullsOps.mayApprove(sql, acting, issue, pull)
  )
    return false;
  const { accountId, ownerId } = acting.actor;
  const asked = {
    acting: null,
    past: [],
    reviewers:
      who.reviewers === null
        ? null
        : new Map([...who.reviewers, [accountId, true] as const]),
  };
  return (
    !isReady(gate(access, { ...asked, reviewers: who.reviewers }, number)) &&
    isReady(
      gate(access, asked, number, {
        authorId: accountId,
        authorOwnerId: ownerId,
        authorChain: acting.act.chain,
        countsAs: acting.act.roleFrom,
        state: "APPROVED",
        revision: pull.revision,
        teams,
      }),
    )
  );
}

/**
 * merge/auto on a base with a merge queue: the auto-merge to enter it with, or null when it's off.
 * The queue's enqueue judges readiness itself.
 */
function attemptQueued(
  access: Repo.ContextAccess,
  number: number,
): Pulls.AutoMerge | null {
  const { sql } = access.context;
  MergeSql.clearAttempt(sql, number);
  const auto = MergeSql.selectAutoMerge(sql, number);
  if (auto !== null) ensureChecked(access, number);
  return auto;
}

/**
 * merge/compute for pull `number` unless its check holds now. A refused check (mergeability that can't be
 * worked out) is one that holds, so an attempt after it asks for nothing more.
 */
function ensureChecked(access: Repo.ContextAccess, number: number): void {
  const { sql } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  const tip = pull === undefined ? undefined : baseTip(sql, pull.baseRef);
  if (
    pull !== undefined &&
    tip !== undefined &&
    checkNow(sql, number, pull, tip) === undefined
  )
    requestCompute(access, number, Date.now());
}

// ---- the merge box ----

/** GET /pulls/:n: the stored pull with the merge aspect's part, its auto-merge and queue. */
function pullVal(access: Repo.ContextAccess, pull: Pulls.Stored): Pulls.Val {
  const { sql } = access.context;
  return {
    ...pull,
    // Its base deleted, there's nothing it merges cleanly into, whatever the last check found.
    mergeable:
      baseTip(sql, pull.base.ref) === undefined ? "unknown" : pull.mergeable,
    autoMerge: MergeSql.selectAutoMerge(sql, pull.number),
    // The queue is stage 4's: no entry yet, but whether the base requires one is the rule's.
    queue: null,
    queueEntry: null,
    queueRequired: askedAt(sql, pull.base.ref)?.mergeQueue != null,
  };
}

/**
 * How pull `number` stands against its base's rule, the same for every reader (no bypass applied, as
 * GitHub's mergeStateStatus): the gate's state, and what its reviews come to where it requires some.
 */
function standing(
  access: Repo.ContextAccess,
  number: number,
  reviewers: Merge.Who["reviewers"],
): Pulls.Standing {
  const g = gate(access, { acting: null, past: [], reviewers }, number);
  return {
    mergeableState: g.mergeableState,
    decision:
      g.required === 0
        ? null
        : g.blockers.some((b) => b.reason === "changes requested")
          ? "changes_requested"
          : g.approvals.length >= g.required
            ? "approved"
            : "review_required",
    rule:
      g.pattern === null ? null : { strict: g.strict, approvals: g.required },
  };
}

/**
 * Each listed pull's status (GET /pulls?status=true), at most Pulls.MAX_STATUS of them: its standing,
 * auto-merge, its head's checks as counts (null without checks:read) and its reviewers' verdicts.
 */
function listedStatus(
  access: Repo.ContextAccess,
  pulls: readonly Pulls.Stored[],
  checks: boolean,
  reviewers: Merge.Who["reviewers"],
): Pulls.ListedStatus[] {
  const { sql, entity } = access.context;
  return pulls.map((p) => ({
    ...standing(access, p.number, reviewers),
    autoMerge: MergeSql.selectAutoMerge(sql, p.number),
    rollup: checks
      ? CiSql.selectRollup(sql, entity.repoId, p.head.oid, null, 0)
      : null,
    verdicts: PullsSql.selectReviewerVerdicts(
      sql,
      entity.repoId,
      p.number,
      Pulls.STATUS_VERDICTS,
    ),
  }));
}

/**
 * How a pull request may land, the first the one to offer: the methods the repository allows. Where a rule
 * refuses merge commits (`linear`), making one is left out, or put last for whoever no such rule holds (`free`).
 */
function allowedMethods(
  entity: Repo.Context["entity"],
  linear: boolean,
  free: boolean,
): Pulls.MergeMethod[] {
  const s = entity.settings;
  const merge = s.allowMergeCommit ? ["merge" as const] : [];
  return [
    ...(linear ? [] : merge),
    ...(s.allowSquashMerge ? ["squash" as const] : []),
    ...(s.allowRebaseMerge ? ["rebase" as const] : []),
    ...(linear && free ? merge : []),
  ];
}

/** Why `method` may not land on `baseRef`, or null: the repository leaves it out, or the branch's rule does. */
function methodRefused(
  access: Repo.ContextAccess,
  baseRef: string,
  method: Pulls.MergeMethod,
  free: (v: Protection.Val) => boolean,
): string | null {
  const { sql, entity } = access.context;
  const linear = covered(sql, baseRef).filter((v) => v.rule.linearHistory);
  if (
    allowedMethods(entity, linear.length > 0, linear.every(free)).includes(
      method,
    )
  )
    return null;
  return allowedMethods(entity, false, false).includes(method)
    ? `protected: merge commits are not allowed on ${baseRef.replace(/^refs\/heads\//, "")} (required_linear_history): squash or rebase instead`
    : `Merge method ${method} is not allowed on this repository`;
}

/** GET /pulls/:n/merge: the pull page's merge section for `who`. */
function mergeBox(
  access: Repo.ContextAccess,
  who: Merge.Who,
  number: number,
  /** The caller's teams, as can() answered them. */
  teams: readonly number[] = [],
): Merge.MergeBox {
  const g = gate(access, who, number);
  const { sql } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  const open = IssuesSql.selectRow(sql, number)?.state === "open";
  const linear =
    pull === undefined
      ? []
      : covered(sql, pull.baseRef).filter((v) => v.rule.linearHistory);
  const writer = who.acting !== null && IssuesOps.atLeast(who.acting, "write");
  return {
    gate: g,
    notCounted: notCounted(access.context.sql, number, who.reviewers),
    allowed: allowedMethods(
      access.context.entity,
      linear.length > 0,
      linear.every((v) => exempt(v, who)),
    ),
    autoMerge: MergeSql.selectAutoMerge(access.context.sql, number),
    approvalMerges: approvalMerges(access, who, teams, number),
    baseSince:
      pull === undefined || !open
        ? null
        : PullsBaseRead.baseSince(
            sql,
            who.acting?.actor.accountId ?? null,
            pull,
          ),
    canMerge: writer && g.blockers.length === 0,
    canAutoMerge: writer && access.context.entity.settings.allowAutoMerge,
    suggestUpdate:
      access.context.entity.settings.allowUpdateBranch && isBehind(g),
    codeOwners: ownersNow(access, number),
    doneWith: writer ? doneWith(access, number) : null,
    missing: missing(access, number),
  };
}

/** The deleted branch a closed pull waits for to be reopened (Merge.MergeBox.missing), as reopening asks (issues-ops.ts mayReopen). */
function missing(access: Repo.ContextAccess, number: number): string | null {
  const { sql, entity } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  if (
    pull === undefined ||
    pull.mergedAt !== null ||
    IssuesSql.selectRow(sql, number)?.state !== "closed"
  )
    return null;
  const gone = (branch: string): boolean =>
    RefsSql.select(sql, "refs/heads/" + branch) === undefined;
  if (
    pull.topic === null &&
    pull.headRepoId === entity.repoId &&
    gone(pull.headRef)
  )
    return pull.headRef;
  return gone(pull.baseRef) ? pull.baseRef : null;
}

/** The merged pull's head branch while it can go (Merge.MergeBox.doneWith). */
function doneWith(access: Repo.ContextAccess, number: number): string | null {
  const { sql, entity } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  if (
    pull === undefined ||
    pull.mergedAt === null ||
    pull.topic !== null ||
    pull.headRepoId !== entity.repoId ||
    entity.settings.archived ||
    PullsSql.selectOpenPullsWithHead(sql, entity.repoId, pull.headRef, 1)
      .length > 0
  )
    return null;
  const head = { ref: pull.headRef, oid: pull.headOid };
  return RefsOps.mergedHead(access.context, head) === undefined
    ? null
    : pull.headRef;
}

/** Whose approval or change request the gate leaves out for want of write access, then or (as `reviewers` says) now. */
function notCounted(
  sql: Repo.Context["sql"],
  number: number,
  reviewers: Merge.Who["reviewers"],
): Repo.AccountId[] {
  const left = PullsSql.selectVerdicts(sql, number).filter(
    (v) => v.state !== "DISMISSED" && reviewers?.get(v.authorId) === false,
  );
  return [
    ...PullsSql.selectNotCounted(sql, number),
    ...left.map((v) => v.authorId),
  ].sort((a, b) => a - b);
}

/** The stored owners, when they're for the pull's current head and its base's current tip. */
function ownersNow(
  access: Repo.ContextAccess,
  number: number,
): Merge.Owners | null {
  const { sql } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  if (pull === undefined) return null;
  const tip = baseTip(sql, pull.baseRef) ?? null;
  return checkNow(sql, number, pull, tip)?.owners ?? null;
}

// ---- retention ----

const SWEEP_PAGE = 100;

/** merge/sweep's step: expired versions, bounded; the next due time, or null. */
function sweep(
  access: Repo.ContextAccess,
  now: number,
): { readonly bytes: number; readonly next: number | null } {
  const { context } = access;
  return context.storage.transactionSync(() => {
    const swept = sweepVersions(context.sql, MergeSql.VERSIONS_TABLE, now, {
      page: SWEEP_PAGE,
    });
    StoredSql.addStoredBytes(context.sql, -swept.bytes);
    const next = swept.more ? now : MergeSql.selectNextSweepDue(context.sql);
    MergeSql.setSweepDue(context.sql, next);
    if (next !== null)
      QueueSql.enqueue(
        context.sql,
        { type: "merge/sweep" },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: next },
      );
    return { bytes: swept.bytes, next };
  });
}

export {
  covered,
  rulesOn,
  askedAt,
  emitFor,
  whoOf,
  gate,
  requestCompute,
  baseTip,
  stoodAt,
  checkNow,
  baseMoved,
  isComputed,
  computeParams,
  recordCheck,
  requestAttempt,
  checksChanged,
  enableAutoMerge,
  disableAutoMerge,
  standDownAutoMerge,
  tellStopped,
  autoMergeIsTheirs,
  autoMergeRefused,
  attemptDue,
  attemptQueued,
  mergeBox,
  standing,
  listedStatus,
  allowedMethods,
  methodRefused,
  exempt,
  pullVal,
  sweep,
  opened,
  closed,
  merged,
  headMoved,
  reconsider,
};
