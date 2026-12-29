// Restoring a kept tip: the one write the refs aspect makes itself. Checked as a push of that tip
// would be (contents:write on the ref; a create, or a force over the tip there now), then one
// transaction re-reads the kept tip and the ref and moves it with RefsSql.apply. What the restore
// replaces is kept in turn, so a restore is undone the same way. It records refs.pushed as a push
// does, so the feed, notify, webhooks and CI see the branch come back.
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as DefaultChecksOps from "../default-checks/default-checks-ops.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import * as IssuesClosing from "../issues/issues-closing.ts";
import { HttpError } from "@githost/lib/http-error";
import * as RecordEvent from "../events/record.ts";
import * as MergeQueueOps from "../merge-queue/merge-queue-ops.ts";
import * as MergeQueuePath from "../merge-queue/merge-queue-path.ts";
import { recordedSession } from "../provenance/session.ts";
import * as CoverOps from "../packs/cover-ops.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as ReclaimOps from "../packs/reclaim-ops.ts";
import { visibleAmong } from "../packs/readable-ops.ts";
import * as PullsApplied from "../pulls/pulls-applied.ts";
import * as MergeHeadGone from "../merge/merge-head-gone.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import { pusherOf } from "../repo/acting.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as CodeFront from "../code/code-front.ts";
import * as SearchOps from "../search/search-ops.ts";
import * as WikiIndexNote from "../wiki/wiki-index-note.ts";
import * as MirrorOps from "../mirror/mirror-ops.ts";
import { can, decidingClaims } from "../repo/can.ts";
import type { Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Refs from "./refs.ts";
import { isEnded, isStarts, isRefName, keptName, ZERO_OID } from "./refs.ts";
import * as RefsActor from "./refs-actor.ts";
import * as RefsSql from "./refs-sql.ts";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import { requirePassed } from "../protection/protection-checks.ts";
import * as ProtectionSql from "../protection/protection-sql.ts";
import type * as PushHooks from "../pushhooks/pushhooks.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import { summary as protectionSummary } from "../protection/protection.ts";
import { covering, covers } from "../repo/patterns.ts";
import * as WatchesOps from "../watches/watches-ops.ts";
import * as AuditBypass from "../audit/audit-bypass.ts";

const HEADS = "refs/heads/";
const QUEUE_REFS = "refs/heads/gh-readonly-queue/";

/**
 * Whether `answer`'s caller may choose an empty repository's default branch by the first branch they
 * make. Choosing one by hand is an administrator's (repo-ops.ts editRepo), so this is too, and not for
 * one held to some branches or paths: theirs would become the branch the limit was there to guard.
 */
const mayChoose = (
  answer: Pick<CanAnswer, "role" | "refs" | "paths">,
): boolean =>
  answer.role === "admin" && answer.refs.length === 0 && !answer.paths.limited;

/**
 * The first branches of a repository with none choose its default branch, so someone bringing one whose
 * branch is `master` gets a working front page at once: the name it was made with when that came, else
 * main, then master, then the first the write names. Never an agent's saved work, nor when a
 * protection rule names the default it has: whoever wrote that has said which branch matters. Only
 * then: a default branch can't be deleted, so a repository that has one never comes back here. Inside
 * the write's transaction, so of two first pushes only one chooses.
 */
function chooseDefault(
  access: Repo.ContextAccess,
  results: readonly Refs.Result[],
  write: Refs.Write,
  now: number,
): void {
  const { context } = access;
  const made = results
    .filter(
      (r) =>
        r.ok &&
        r.name.startsWith(HEADS) &&
        !r.name.startsWith(QUEUE_REFS) &&
        !isEnded(r.name),
    )
    .map((r) => r.name.slice(HEADS.length));
  const was = context.entity.defaultBranch;
  const name = [was, "main", "master"].find((n) => made.includes(n)) ?? made[0];
  if (name === undefined || name === was) return;
  const rules = ProtectionSql.applied(context.sql).map(protectionSummary);
  if (rules.some((r) => covers(HEADS + was, r))) return;
  setDefault(context, name, write.act, now);
}

/** An empty repository's default branch is `name`, by `act`: inside the caller's transaction. */
function setDefault(
  context: Repo.Context,
  name: string,
  act: Acts.Def,
  now: number,
): void {
  const was = context.entity.defaultBranch;
  const after = RepoSql.update(
    context.sql,
    context.entity,
    { defaultBranch: name },
    now,
  );
  context.entity = after;
  RecordEvent.event(
    context,
    {
      type: "repo.edited",
      actor: Acts.actorOf(act),
      subject: { kind: "repo", id: String(after.repoId) },
      payload: {
        name: after.name,
        visibility: after.visibility,
        defaultBranch: after.defaultBranch,
        defaultBranchFrom: was,
        renamedFrom: null,
        visibilityFrom: null,
      },
    },
    now,
    { act: ActsSql.put(context.sql, act) },
  );
}

/**
 * Every ref write's one door, inside the caller's transaction (synchronous, no await): RefsSql.apply,
 * then what follows a moved ref in this Domain. The push (/git/receive/commit), a restore, a merge
 * and the merge queue's group refs all write through here, so what a moved branch sets off (the
 * merge aspect's baseMoved: mergeability, the queue, auto-merge) can't be missed by one of them.
 */
function applyRefs(
  access: Repo.ContextAccess,
  commands: readonly Refs.Command[],
  write: Refs.Write,
  now: number,
  atomic: boolean,
): Refs.Result[] {
  const first =
    write.choosesDefault === true && !RefsSql.hasBranches(access.context.sql);
  // What a clone may reach already, before the write: a ref moved to one brings nothing new to reach.
  const reachable =
    write.visibleOnly === true
      ? new Set<string>()
      : visibleAmong(
          access.context,
          commands.flatMap((c) => (c.new === ZERO_OID ? [] : [c.new])),
        );
  // Saved work in a public repository is in hidden packs (git-receive.ts), and no clone may reach it.
  const apart = (c: Refs.Command): boolean =>
    access.context.entity.visibility === "public" && isEnded(c.name);
  const onDefault = HEADS + access.context.entity.defaultBranch;
  const results = RefsSql.apply(
    access.context.sql,
    commands,
    write.addsToHead === true && commands.some((c) => c.name === onDefault)
      ? { ...write, addsToHead: undefined }
      : write,
    now,
    atomic,
  );
  // A merge queue group's own ref goes when the group is dropped, and its commit with it: only the
  // landing on its base reaches it for good.
  PacksSql.reachStray(
    access.context.sql,
    commands.flatMap((c, i) =>
      results[i]?.ok === true &&
      c.new !== ZERO_OID &&
      !c.name.startsWith(QUEUE_REFS) &&
      !apart(c)
        ? [c.new]
        : [],
    ),
  );
  // What a clone may be given changed: a kept tip's commits, or a ref
  // that may now reach into a hidden pack. A push's check never sees a hidden pack.
  ReclaimOps.noteHidden(
    access.context.sql,
    {
      kept: commands.some(
        (c, i) => results[i]?.ok === true && RefsSql.keeps(c),
      ),
      moved:
        write.visibleOnly !== true &&
        commands.some(
          (c, i) =>
            results[i]?.ok === true &&
            c.new !== ZERO_OID &&
            !reachable.has(c.new) &&
            !apart(c),
        ),
    },
    now,
  );
  // A clone's cover a ref moved away from goes, and the next is asked for now (cover-ops.ts).
  if (results.some((r) => r.ok === true))
    CoverOps.refsMoved(access.context, now);
  if (first) chooseDefault(access, results, write, now);
  // An update let past its branch's rule is in the audit log with it.
  AuditBypass.recordSkips(
    access,
    commands.flatMap((c, i) =>
      results[i]?.ok === true && c.skipped !== undefined && c.skipped.length > 0
        ? [
            {
              ref: c.name,
              old: c.old,
              new: c.new,
              skipped: c.skipped,
              pull: null,
              merge: null,
            },
          ]
        : [],
    ),
    now,
  );
  // The repository's row at the payer's Tenant follows every write that moved a ref: pushed_at
  // first (a push's, which GitHub's `pushed` order reads), then its facts. A save of an agent's
  // unpushed work isn't a push, whether it's made or deleted, so it leaves pushed_at as it was.
  if (results.some((r) => r.ok)) {
    if (
      (write.reason === "push" || write.reason === "github") &&
      commands.some((c, i) => results[i]?.ok === true && !isEnded(c.name))
    )
      RepoSql.setPushedAt(access.context.sql, now);
    if (write.factsWithEvent !== true)
      ReplicationOps.recordFacts(access.context, now);
  }
  // A branch that moved (or was deleted) recomputes its pulls' mergeability and rebuilds (or, when
  // deleted, clears) its merge queue (MergeQueueOps.baseMoved); the queue's own refs aren't bases.
  const byName = new Map(commands.map((c) => [c.name, c]));
  // HEAD's branch moved: code search's index follows it (SearchOps.noteTip, a build a little later).
  const head = RefsSql.selectHead(
    access.context.sql,
    access.context.entity.defaultBranch,
  );
  // A merge-queue ref is never the branch searched, even where it is the only one.
  if (
    head !== undefined &&
    !head.startsWith(QUEUE_REFS) &&
    results.some((r) => r.ok && r.name === head)
  ) {
    SearchOps.noteTip(access.context.sql, now);
    // And its front page's answers, once it's quiet.
    CodeFront.noteTip(access.context.sql, now);
    if (access.context.entity.wikiOf !== null)
      WikiIndexNote.noteTip(access.context.sql, now);
  }
  // The default branch or a v* tag moved: the mirror follows it (MirrorOps.noteRefs, a push a little later).
  MirrorOps.noteRefs(
    access.context.sql,
    access.context.entity.defaultBranch,
    results.filter((r) => r.ok).map((r) => r.name),
    now,
  );
  const defaultRef = HEADS + access.context.entity.defaultBranch;
  // Whether the default branch passes is its newest checked commit's answer (Home).
  if (results.some((r) => r.ok && r.name === defaultRef))
    DefaultChecksOps.tipMoved(access.context, now);
  // And the open pulls it heads follow it (MergeQueueOps.pushedHead): a new revision each, as the
  // ref's author. Each branch heads at most PullsOps.MAX_TRACKING open pulls.
  const by = pusherOf(access, write);
  for (const r of results) {
    const c = byName.get(r.name);
    // A moved branch may ring its watchers (watches/ring, armed here; matching is the step's).
    if (r.ok && c !== undefined) {
      WatchesOps.refMoved(access, write, c, now);
      // Its own row of open work (overlaps, §5): rewritten, dropped, or the sweep armed.
      OverlapsOps.refMoved(access, write, c, now);
    }
    // The default branch moved (not created or deleted): what it gained may close issues. A
    // hook's commit closes nothing by its words: its message quotes a title anyone may have written.
    if (
      r.ok &&
      write.act.hook === null &&
      c !== undefined &&
      r.name === defaultRef &&
      c.old !== ZERO_OID &&
      c.new !== ZERO_OID
    )
      IssuesClosing.armClosing(access, write.act, c.old, c.new, now);
    if (
      r.ok &&
      c !== undefined &&
      r.name.startsWith(HEADS) &&
      !r.name.startsWith(QUEUE_REFS)
    ) {
      const branch = r.name.slice(HEADS.length);
      MergeQueueOps.baseMoved(
        access,
        MergeQueuePath.domainPath,
        branch,
        {
          from: c.old === ZERO_OID ? null : c.old,
          tip: c.new === ZERO_OID ? null : c.new,
        },
        now,
      );
      // Bases with pulls from this branch (a fork's) are told (forks/sync-outgoing, armed here).
      ForksOps.headPushed(
        access.context.sql,
        branch,
        { before: c.old, after: c.new, forced: c.forced !== false },
        write.act,
        write.applies,
      );
      if (c.new === ZERO_OID)
        MergeHeadGone.headDeleted(
          access.context.sql,
          access.context.entity.repoId,
          branch,
          write.act,
        );
      else
        MergeQueueOps.pushedHead(
          access,
          MergeQueuePath.domainPath,
          by,
          {
            branch,
            before: c.old,
            after: c.new,
            // Unknown counts as a rewrite (protect.rs's check): the outdate then reads both sides.
            forced: c.forced !== false,
            act: write.act,
            workflows: c.workflows,
          },
          now,
        );
      const { repoId } = access.context.entity;
      if (c.new !== ZERO_OID && write.applies?.repoId === repoId)
        PullsApplied.mark(
          access.context.sql,
          { repoId, ref: branch },
          write.applies,
          c.new,
        );
    }
  }
  return results;
}

const notKept = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "no kept tip with that id: it was never kept, or it expired",
  });
};

/** Whether the caller may write here: what decides who sees a tip that was taken back. */
async function mayWrite(access: Repo.ContextAccess): Promise<boolean> {
  try {
    await can(access, "contents:write");
    return true;
  } catch (error) {
    if (error instanceof HttpError && [401, 403, 404].includes(error.status))
      return false;
    throw error;
  }
}

/**
 * A page of the log without the ids that were taken back: those of updates a later deletion or
 * forced update of the same ref came after, and what that one replaced. Every id before it, since
 * which of them it undid takes a walk of history to say; but one a ref points at now, or a pull
 * request shows, stays. Undefined when there's nothing to leave out.
 */
function withoutTakenBack(
  sql: SqlStorage,
  updates: readonly Repo.RefUpdate[],
): Repo.RefUpdate[] | undefined {
  const replaced = new Map<string, number>();
  const shown = new Map<string, boolean>();
  const of = (ref: string, oid: Repo.Oid | null): Repo.Oid | null => {
    if (oid === null || oid === ZERO_OID) return oid;
    const key = `${ref} ${oid}`;
    let show = shown.get(key);
    if (show === undefined) {
      show = RefsSql.isTip(sql, ref, oid) || PullsSql.selectShows(sql, oid);
      shown.set(key, show);
    }
    return show ? oid : null;
  };
  const items = updates.map((u) => {
    let last = replaced.get(u.ref);
    if (last === undefined) {
      last = RefsSql.selectLastReplaced(sql, u.ref);
      replaced.set(u.ref, last);
    }
    if (u.seq > last) return u;
    const old = of(u.ref, u.old);
    const now = u.seq < last ? of(u.ref, u.new) : u.new;
    return {
      ...u,
      old,
      new: now,
      // Its words went with its id.
      ...(now === null ? { title: undefined } : {}),
      kept: u.kept && old !== null,
    };
  });
  return items.some((u) => u.old === null || u.new === null)
    ? items
    : undefined;
}

/** Who can() let through, for the record: an administrator is always someone. */
function actorOf(answer: CanAnswer): Repo.Actor | null {
  const { accountId, ownerId } = answer.subject;
  return accountId === null ? null : { accountId, ownerId };
}

/**
 * Remove kept tip `seq` for good, by an administrator of the repository: gone from the list now, and
 * reclaim is asked for, which drops what only it reached. No pack listed since the last scan vouches
 * for a read by id any more (ReclaimOps.noteExpired), but what that scan found reachable through the tip may still be read by its SHA until the next scan, and
 * after that only if something else reaches it. This isn't removing a commit: taking one out for
 * good, at once, is the removals flow (packs/removal-ops.ts). Who removed it is recorded. `name`
 * guards against another tip's seq.
 */
async function removeKept(
  access: Repo.ContextAccess,
  seq: number,
  name: string | undefined,
  now: number,
): Promise<void> {
  const by = actorOf(await can(access, "members:admin"));
  const { sql, storage } = access.context;
  storage.transactionSync(() => {
    const kept = RefsSql.selectKept(sql, seq);
    if (kept === undefined || (name !== undefined && keptName(kept) !== name))
      return notKept();
    RefsSql.deleteKept(sql, seq);
    RefsSql.insertKeptRemoval(sql, {
      ref: kept.ref,
      replacedAt: kept.at,
      tips: 1,
      by,
      at: now,
    });
    RefsActor.forgetTitles(sql, now);
    ReclaimOps.noteExpired(sql, now);
    ReclaimOps.askReclaim(sql, now);
  });
}

/** Remove every tip kept so far, as removeKept (not a removal of commits either). → how many. */
async function removeAllKept(
  access: Repo.ContextAccess,
  now: number,
): Promise<number> {
  const by = actorOf(await can(access, "members:admin"));
  const { sql, storage } = access.context;
  return storage.transactionSync(() => {
    const tips = RefsSql.askExpireKept(sql, now, by, now);
    if (tips > 0) {
      RefsActor.forgetTitles(sql, now);
      ReclaimOps.noteExpired(sql, now);
    }
    return tips;
  });
}

/**
 * Put kept tip `seq` back at its ref, or at `restore.ref`. To its own ref it replaces whatever is
 * there (force), unless `restore.absent` asks for it only while it's gone (409); to another ref, that
 * ref must not exist (422). 409 when the ref moved between the check and the write.
 */
async function restoreKept(
  access: Repo.ContextAccess,
  seq: number,
  restore: Refs.KeptRestore,
  now: number,
): Promise<Refs.KeptRestored> {
  const { context } = access;
  const found = RefsSql.selectKept(context.sql, seq);
  // A name is the kept tip's whole name or none of it: its ref and time as well as its seq.
  const kept =
    found !== undefined &&
    (restore.name === undefined || keptName(found) === restore.name)
      ? found
      : undefined;
  const target = restore.ref ?? kept?.ref;
  if (kept === undefined || target === undefined || !isRefName(target)) {
    // Checked first, so only a writer learns whether the tip is kept.
    await can(access, "contents:write");
    if (kept === undefined) return notKept();
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `${target ?? ""} is not a valid ref name`,
    });
  }
  const current = RefsSql.select(context.sql, target);
  if (
    restore.absent === true &&
    current !== undefined &&
    current.oid !== kept.oid
  ) {
    // Judged as a write, not as a force of what's there: the name is why, whatever its rules say.
    await can(access, "contents:write");
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: `${target} exists again: it's at ${current.oid}`,
    });
  }
  const answer = await can(access, "contents:write", {
    ref: target,
    create: current === undefined,
    force: current !== undefined,
  });
  if (target !== kept.ref && current !== undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: `${target} already exists: restore to a new ref, or to ${kept.ref}`,
    });
  if (current?.oid === kept.oid) return { ref: target, oid: kept.oid };
  // A path-limited writer undoes nobody's changes, so it restores only to a new ref, and only what
  // a branch or a tag has held here, as a push of a new branch there would be.
  if (answer.paths.limited) {
    const was = RefsSql.wasTip(context.sql, kept.peeled ?? kept.oid);
    if (current !== undefined || !was.ok)
      throw new HttpError({
        status: 403,
        type: "forbidden",
        message:
          current === undefined && !was.ok
            ? was.why
            : "your writes are limited to some paths, so restore this tip to a new ref",
      });
  }
  // Held by the branch's required checks as that push would be; a branch that's gone comes back as a new one does.
  const pastChecks = requirePassed(
    context.sql,
    target,
    kept.peeled ?? kept.oid,
    answer.past,
    current === undefined,
  );
  // Judged by the push hooks as a push of the kept tip would be (main's restore).
  const hooks = await judged(access, {
    ref: target,
    old: current?.oid ?? ZERO_OID,
    new: kept.oid,
    admin: answer.role === "admin",
    packs: [],
  });
  const claims = decidingClaims(access.claims);
  const subject = answer.subject;
  const session = recordedSession(
    context.env.PUBLIC_ORIGIN,
    null,
    subject.login,
    claims !== undefined && "session" in claims ? claims.session : null,
  );
  return context.storage.transactionSync(() => {
    // Re-read both after the await: expiry, a push or another restore may have run.
    if (RefsSql.selectKept(context.sql, seq) === undefined) notKept();
    const now2 = RefsSql.select(context.sql, target)?.oid ?? ZERO_OID;
    if (now2 !== (current?.oid ?? ZERO_OID))
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: `${target} moved while restoring: it's at ${now2} now`,
      });
    const reason =
      answer.bypass !== null || pastChecks.length > 0 ? "bypass" : "restore";
    const write: Refs.Write = {
      act: answer.act,
      reason,
      session,
    };
    const [result] = applyRefs(
      access,
      [
        {
          name: target,
          old: now2,
          new: kept.oid,
          peeled: kept.peeled,
          forced: true,
          skipped: [...answer.skipped, ...pastChecks],
        },
      ],
      write,
      now,
      true,
    );
    if (result?.ok !== true)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: `${target} moved while restoring`,
      });
    PushHooksWrite.commitWrite(
      access,
      hooks,
      {
        act: write.act,
        ref: target,
        old: now2,
        new: kept.oid,
        pull: null,
      },
      now,
    );
    RecordEvent.event(
      context,
      {
        type: "refs.pushed",
        // An account only, as a push's event (git-receive.ts): a job is none.
        actor: subject.accountId === null ? null : Acts.actorOf(answer.act),
        subject: { kind: "ref", id: target },
        payload: {
          ref: target,
          old: now2,
          new: kept.oid,
          forced: now2 !== ZERO_OID,
          reason,
          session,
          restored: seq,
        },
      },
      now,
      { act: ActsSql.put(context.sql, answer.act) },
    );
    return { ref: target, oid: kept.oid };
  });
}

/**
 * The refs.pushed event of a move this repository made itself (a merge, the queue's landing, a
 * fork's sync, a merged head's deletion), in the transaction that applied it: what the feed, the
 * `push` webhook and `on: push` workflows read. The queue's own refs have none.
 */
function recordPushed(
  access: Repo.ContextAccess,
  moved: {
    readonly ref: string;
    readonly old: Repo.Oid;
    readonly new: Repo.Oid;
  },
  write: Refs.Write,
  now: number,
  /** The new tip doesn't contain the old one (a rebase). */
  forced = false,
  /** Its workflows don't run for it: code that came from GitHub (githost#1180). */
  workflowsSkipped = false,
): void {
  RecordEvent.event(
    access.context,
    {
      type: "refs.pushed",
      actor: Acts.actorOf(write.act),
      subject: { kind: "ref", id: moved.ref },
      payload: {
        ...moved,
        forced,
        reason: write.reason,
        session: write.session,
        ...(workflowsSkipped ? { workflowsSkipped: true } : {}),
      },
    },
    now,
    { act: ActsSql.put(access.context.sql, write.act) },
  );
}

const unprocessable = (message: string): never => {
  throw new HttpError({ status: 422, type: "validation", message });
};

/**
 * Delete `ref` (GitHub's `DELETE /git/refs/{ref}`), checked as a push of its deletion would be:
 * contents:write on the ref, and protection's allow_deletions. The default branch is refused (make
 * another the default first), and a ref that doesn't exist is 422 "Reference does not exist", as
 * GitHub answers; both only after the write check, so only a writer learns which refs exist. The
 * tip is kept (kept_tips), so `POST /refs/kept/:seq/restore` undoes it. 409 when the ref moved
 * between the check and the write.
 */
/** A write judged by the push hooks before its transaction: their verdict, or 422 with their refusal. */
async function judged(
  access: Repo.ContextAccess,
  w: PushHooksWrite.Write,
): Promise<PushHooks.Verdict | null> {
  const j = await PushHooksWrite.judgeWrite(access, w);
  if ("refused" in j)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: j.refused,
    });
  return j.verdict;
}

/**
 * The deletion of `ref` checked as a push of it would be. A writer refused by a protection rule is
 * told as GitHub tells it, 422 "Cannot delete this protected branch" (the rule's reason after it);
 * a caller who may not write at all is refused 403 first, as main's route was.
 */
async function deletionAllowed(
  access: Repo.ContextAccess,
  ref: string,
): Promise<Awaited<ReturnType<typeof can>>> {
  if (!protectedOf(access.context.sql)(ref))
    return can(access, "contents:write", { ref, delete: true });
  await can(access, "contents:write");
  try {
    return await can(access, "contents:write", { ref, delete: true });
  } catch (error) {
    if (error instanceof HttpError && error.status === 403)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: "Cannot delete this protected branch: " + error.message,
      });
    throw error;
  }
}

async function deleteRef(
  access: Repo.ContextAccess,
  ref: string,
  now: number,
): Promise<Refs.Deleted> {
  const { context } = access;
  // A branch or a tag, as GitHub's DELETE git/refs takes; any other ref "does not exist" to it.
  const current =
    isRefName(ref) && /^refs\/(heads|tags)\/./.test(ref)
      ? RefsSql.select(context.sql, ref)
      : undefined;
  if (current === undefined) {
    await can(access, "contents:write");
    return unprocessable("Reference does not exist");
  }
  if (ref === HEADS + context.entity.defaultBranch) {
    await can(access, "contents:write");
    return unprocessable(
      "Cannot delete the default branch: make another branch the default first",
    );
  }
  const answer = await deletionAllowed(access, ref);
  // Judged by the push hooks as git's deletion is. It changes no paths.
  const hooks = await judged(access, {
    ref,
    old: current.oid,
    new: ZERO_OID,
    admin: answer.role === "admin",
    packs: [],
    paths: [],
  });
  const claims = decidingClaims(access.claims);
  const subject = answer.subject;
  const session = recordedSession(
    context.env.PUBLIC_ORIGIN,
    null,
    subject.login,
    claims !== undefined && "session" in claims ? claims.session : null,
  );
  return context.storage.transactionSync(() => {
    // Re-read after the await: a push or a restore may have moved it.
    const now2 = RefsSql.select(context.sql, ref)?.oid ?? ZERO_OID;
    if (now2 !== current.oid)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: `${ref} moved while deleting: it's at ${now2} now`,
      });
    const reason = answer.bypass !== null ? "bypass" : "push";
    const write: Refs.Write = {
      act: answer.act,
      reason,
      session,
    };
    const [result] = applyRefs(
      access,
      [{ name: ref, old: current.oid, new: ZERO_OID, forced: false }],
      write,
      now,
      true,
    );
    if (result?.ok !== true)
      throw new HttpError({
        status: 409,
        type: "conflict",
        message: `${ref} moved while deleting`,
      });
    PushHooksWrite.commitWrite(
      access,
      hooks,
      {
        act: write.act,
        ref,
        old: current.oid,
        new: ZERO_OID,
        pull: null,
      },
      now,
    );
    RecordEvent.event(
      context,
      {
        type: "refs.pushed",
        // An account only, as a push's event (git-receive.ts): a job is none.
        actor: subject.accountId === null ? null : Acts.actorOf(answer.act),
        subject: { kind: "ref", id: ref },
        payload: {
          ref,
          old: current.oid,
          new: ZERO_OID,
          forced: false,
          reason,
          session,
        },
      },
      now,
      { act: ActsSql.put(context.sql, answer.act) },
    );
    return { ref, oid: current.oid, kept: RefsSql.lastLogSeq(context.sql) };
  });
}

/**
 * A merged pull's head branch while deleting it loses nothing and nothing forbids it: this repository's,
 * still at the merged head (a push since has work the merge didn't), not the default branch, and
 * its protection allows deletions. Its full name, or undefined.
 */
function mergedHead(
  context: Repo.Context,
  head: { readonly ref: string; readonly oid: Repo.Oid },
): string | undefined {
  const { sql, entity } = context;
  const short = head.ref.startsWith(HEADS)
    ? head.ref.slice(HEADS.length)
    : head.ref;
  const ref = HEADS + short;
  if (short === entity.defaultBranch) return undefined;
  if (RefsSql.select(sql, ref)?.oid !== head.oid) return undefined;
  return covering(ref, ProtectionSql.applied(sql).map(protectionSummary)).some(
    (rule) => rule.lock || !rule.deletions,
  )
    ? undefined
    : ref;
}

/**
 * The repository's delete_branch_on_merge, and a program's start's own branch without it, inside the
 * merge's transaction (synchronous): delete the
 * merged pull's head branch when it's this repository's (a fork's head isn't ours to delete) and
 * `mergedHead` says it may go, and no other open pull comes from it, which would close. Open pulls into it move to the base it merged into (merge-base-gone.ts). Written as the
 * merge's own update, by the merger; the tip is kept, so it can be restored. Whether it was deleted.
 */
function deleteMergedHead(
  access: Repo.ContextAccess,
  write: Refs.Write,
  head: { readonly ref: string; readonly oid: Repo.Oid },
  now: number,
): boolean {
  if (
    !access.context.entity.settings.deleteBranchOnMerge &&
    !isStarts(head.ref)
  )
    return false;
  const ref = mergedHead(access.context, head);
  if (
    ref === undefined ||
    PullsSql.selectOpenPullsWithHead(
      access.context.sql,
      access.context.entity.repoId,
      ref.slice(HEADS.length),
      1,
    ).length > 0
  )
    return false;
  const [result] = applyRefs(
    access,
    [{ name: ref, old: head.oid, new: ZERO_OID, forced: false }],
    write,
    now,
    true,
  );
  if (result?.ok !== true) return false;
  recordPushed(access, { ref, old: head.oid, new: ZERO_OID }, write, now);
  return true;
}

/** Whether a rule covers each branch, as can() finds it. */
function protectedOf(sql: SqlStorage): (ref: string) => boolean {
  const rules = ProtectionSql.applied(sql);
  return (ref) => rules.some((r) => covers(ref, r));
}

/**
 * `GET /refs/branches`: GitHub's branch list, by name, a page of `perPage` from `page` (1-based), and
 * whether another follows. The whole list reads its page, one more, and those before it. Only the
 * protected or unprotected ones reads on until it has found that many, or the branches end.
 */
function branches(
  sql: SqlStorage,
  q: Refs.BranchQuery,
  hideSaved: boolean,
): Refs.BranchPage {
  const covered = protectedOf(sql);
  const from = (q.page - 1) * q.perPage;
  const found: Refs.Branch[] = [];
  const pageOf = (): Refs.BranchPage => ({
    items: found.slice(0, q.perPage),
    more: found.length > q.perPage,
  });
  const shown = (r: { name: string; oid: string }): Refs.Branch => ({
    name: r.name.slice(HEADS.length),
    oid: r.oid,
    protected: covered(r.name),
  });
  if (q.protected === null) {
    const page = {
      prefix: HEADS,
      after: "",
      limit: q.perPage + 1,
      skip: from,
      hideSaved,
    };
    found.push(...RefsSql.selectMany(sql, page).map(shown));
    return pageOf();
  }
  let skipped = 0;
  for (const r of RefsSql.iterateBranches(sql, hideSaved)) {
    const b = shown(r);
    if (b.protected !== q.protected) continue;
    if (skipped < from) skipped += 1;
    else if (found.push(b) > q.perPage) break;
  }
  return pageOf();
}

/** `GET /refs/branches?name=`: one branch, or 404 "Branch not found". */
function branch(sql: SqlStorage, name: string): Refs.Branch {
  const ref = HEADS + name;
  const r = RefsSql.select(sql, ref);
  if (r === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Branch not found",
    });
  return { name, oid: r.oid, protected: protectedOf(sql)(ref) };
}

export {
  applyRefs as apply,
  branch,
  branches,
  deleteMergedHead,
  mergedHead,
  deleteRef,
  recordPushed,
  mayChoose,
  mayWrite,
  removeAllKept,
  removeKept,
  restoreKept,
  setDefault,
  withoutTakenBack,
};
