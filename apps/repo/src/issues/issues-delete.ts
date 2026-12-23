// Deleting an issue (githost#551), as a repository's admins can on GitHub, with githost's undo: an
// admin's delete hides it at once (410 everywhere, out of every list, count and search), and it can be
// restored as it was until the repository's restore window ends, when the issues sweep purges it in
// pages. A person may purge it at once, as they may a deleted repository: an agent can delete but
// never make it gone for good. Its number stays taken, and answers 410 for good.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as AuditSql from "@githost/lib/audit-sql";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { RESTORE_WINDOW_MS } from "@githost/lib/versions";
import * as ActsSql from "../acts/acts-sql.ts";
import type * as Acts from "../acts/acts.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as NotifyStands from "../notify/notify-stands.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Issues from "./issues.ts";
import type { UnblockedMessage } from "./issues-deps.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesSql from "./issues-sql.ts";
import * as IssuesXref from "./issues-xref.ts";

type IssueDeleted = Issues.Deleted;

function deletedOf(row: IssuesSql.HiddenRow, now: number): IssueDeleted {
  return {
    number: row.number,
    deletedAt: row.hiddenAt,
    deletedBy: row.hiddenBy,
    // Judged against now: a person's purge is final the moment they ask, and a window that has
    // passed is over, whether or not the sweep has reached it yet.
    restorableUntil:
      row.purgedAt === null && row.purgeAt !== null && row.purgeAt > now
        ? row.purgeAt
        : null,
    purged: row.purgedAt !== null,
  };
}

/** The deleted issue `number`, or 404 when there's no such deleted issue. */
function readDeleted(
  access: Repo.ContextAccess,
  number: number,
  now: number,
): IssueDeleted {
  const row = IssuesSql.selectHidden(access.context.sql, number);
  if (row === undefined)
    return IssuesOps.notFound("no deleted issue " + String(number));
  return deletedOf(row, now);
}

/** Run the sweep no later than `due`: the purge of a deleted issue waits on it. */
function sweepBy(sql: SqlStorage, due: number): void {
  IssuesSql.armSweep(sql, due);
  QueueSql.enqueue(
    sql,
    { type: "issues/sweep" },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: due },
  );
}

/**
 * Issue `number` went or came back: as when it closes or reopens, the ends of its dependencies elsewhere
 * and the owner's search hear how things stand (issues-deps-away.ts stateStep). Nothing with none.
 */
function tellDependencies(sql: SqlStorage, number: number, now: number): void {
  if (!IssuesSql.hasDependencies(sql, number)) return;
  QueueSql.enqueue(
    sql,
    { type: "issues/dep-state", number },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
}

/** Comments one turn takes the quotes of back. */
const UNQUOTE_PAGE = 25;

/**
 * What a deleted issue's comments said of other issues, on those issues' lines in people's notifications,
 * is taken back a page of comments a turn; its body's, in the delete itself. A restore doesn't bring them
 * again: the other issues' pages still say the issue mentioned them.
 */
interface UnquoteMessage {
  readonly type: "issues/unquote";
  readonly number: number;
  readonly by: Repo.Actor;
  readonly act: Acts.Id;
  /** Past this comment. */
  readonly after: number;
}

const unquotePolicy: Queue.TypePolicy = {
  kind: "must-not-be-lost",
  ifStuck: "stored",
  why:
    "Lost, a deleted issue's words stay on the lines of the issues its comments named. It reads DO SQL " +
    "only and calls nothing, so it has nothing to retry.",
  cost: 0,
  // A page of comments, and for each that names issues one message for those here and one for those
  // elsewhere; then the next page queued.
  rows: { read: 200, written: 200 },
};

/** issues/unquote: one page, then the next. Nothing once the issue is back. */
function receiveUnquote(context: Repo.Context, message: UnquoteMessage): void {
  const { sql } = context;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const { number } = message;
    if (IssuesSql.selectHidden(sql, number) === undefined) return;
    const page = IssuesSql.selectCommentsAfter(
      sql,
      number,
      message.after,
      UNQUOTE_PAGE,
    );
    for (const c of page)
      IssuesXref.rewritten(
        context,
        { actor: message.by, act: message.act },
        {
          number,
          title: "",
          isPull: false,
          commentId: c.commentId,
          copied: c.authorOutside !== null,
        },
        c.body,
        "",
        now,
      );
    const last = page.at(-1);
    if (page.length === UNQUOTE_PAGE && last !== undefined)
      enqueueUnquote(sql, { ...message, after: last.commentId });
  });
}

function enqueueUnquote(sql: SqlStorage, message: UnquoteMessage): void {
  QueueSql.enqueue(sql, message, { priority: Queue.PRIORITY_BACKGROUND });
}

const auditOn = (access: Repo.ContextAccess) =>
  ({ kind: "repository", id: access.context.entity.repoId }) as const;

/**
 * DELETE /issues/:number, for a repository admin (the route checks): the issue is hidden at once and
 * restorable until the window ends. 422 for a pull request, which GitHub never deletes; 410 for one
 * deleted already.
 */
function deleteIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  now: number,
): IssueDeleted {
  const { sql } = access.context;
  return AuditActs.byCaller(access, { now }, () => {
    const row =
      IssuesSql.selectRow(sql, number) ?? IssuesOps.missing(sql, number);
    if (row.isPull !== 0)
      throw new HttpError({
        status: 422,
        type: "unprocessable",
        message: "A pull request can't be deleted; close it instead",
      });
    const until = now + RESTORE_WINDOW_MS;
    IssuesSql.hideIssue(sql, number, acting.actor, now, until);
    // Said once it's hidden: what an event tells the payer's Tenant is read from the rows as it's
    // recorded, so search and the lists are told it's gone, and no title goes with it.
    IssuesOps.emit(
      access,
      acting,
      "issues.deleted",
      IssuesOps.issueSubject(number),
      {},
      now,
    );
    AuditSql.entry(sql, {
      what: "issue",
      who: null,
      on: auditOn(access),
      before: { number, deleted: false },
      after: { number, deleted: true, restorableUntil: until },
    });
    // What it blocked is waiting for nothing here now, and whoever has it is told, as when its last
    // blocker is taken off; a closed one was in nobody's way.
    tellDependencies(sql, number, now);
    const unblocked =
      row.state === "open" ? IssuesSql.selectUnblockedBy(sql, number) : [];
    if (unblocked.length > 0)
      QueueSql.enqueue(
        sql,
        {
          type: "issues/unblocked",
          by: number,
          actor: acting.actor,
          numbers: unblocked,
          how: "unlinked",
        } satisfies UnblockedMessage,
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
    // Its words leave everyone's notifications, and the lines of the issues it named.
    NotifyStands.enqueue(sql, { number, stands: "deleted", at: now });
    IssuesXref.rewritten(
      access.context,
      acting,
      {
        number,
        title: "",
        isPull: false,
        copied: row.authorOutside !== null,
      },
      row.body,
      "",
      now,
    );
    enqueueUnquote(sql, {
      type: "issues/unquote",
      number,
      by: acting.actor,
      act: ActsSql.put(sql, acting.act),
      after: 0,
    });
    sweepBy(sql, until);
    return readDeleted(access, number, now);
  });
}

/** POST /issues/:number/restore, for a repository admin: back as it was, if it's not purged yet. */
function restoreIssue(
  access: Repo.ContextAccess,
  acting: Issues.Acting,
  number: number,
  now: number,
): Issues.Val {
  const { sql } = access.context;
  return AuditActs.byCaller(access, { now }, () => {
    const was = readDeleted(access, number, now);
    if (was.restorableUntil === null)
      throw new HttpError({
        status: 410,
        type: "deleted",
        message: "This issue was deleted for good and can't be restored",
      });
    IssuesSql.restoreIssue(sql, number);
    tellDependencies(sql, number, now);
    // Before the event, so what's told of it from now on finds each Inbox's lines back.
    NotifyStands.enqueue(sql, { number, stands: "restored", at: now });
    IssuesOps.emit(
      access,
      acting,
      "issues.undeleted",
      IssuesOps.issueSubject(number),
      {},
      now,
    );
    // After the event, whose entry they're added to: search by who's in it finds it again.
    ReplicationOps.retellPeople(access.context, number);
    AuditSql.entry(sql, {
      what: "issue",
      who: null,
      on: auditOn(access),
      before: { number, deleted: true, restorableUntil: was.restorableUntil },
      after: { number, deleted: false },
    });
    return IssuesOps.mustIssue(access, number);
  });
}

/**
 * POST /issues/:number/purge, for a person who is a repository admin (the route checks): a deleted
 * issue goes for good now, in the sweep's pages, rather than at the window's end.
 */
function purgeIssue(
  access: Repo.ContextAccess,
  number: number,
  now: number,
): IssueDeleted {
  const { sql } = access.context;
  return AuditActs.byCaller(access, { now }, () => {
    const was = readDeleted(access, number, now);
    if (was.restorableUntil === null) return was;
    IssuesSql.purgeSoon(sql, number, now);
    AuditSql.entry(sql, {
      what: "issue",
      who: null,
      on: auditOn(access),
      before: { number, deleted: true, restorableUntil: was.restorableUntil },
      after: null,
    });
    sweepBy(sql, now);
    return readDeleted(access, number, now);
  });
}

export type { UnquoteMessage };
export {
  deleteIssue,
  restoreIssue,
  purgeIssue,
  readDeleted,
  receiveUnquote,
  unquotePolicy,
};
