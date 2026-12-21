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
import * as AuditActs from "../audit/audit-acts.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Issues from "./issues.ts";
import * as IssuesOps from "./issues-ops.ts";
import * as IssuesSql from "./issues-sql.ts";

/** What a deleted issue's page and routes say of it: who deleted it, when, and until when it can come back. */
interface IssueDeleted {
  readonly number: number;
  readonly deletedAt: number;
  readonly deletedBy: number;
  /** Until when an admin may restore it; null once it's purged, or being purged. */
  readonly restorableUntil: number | null;
  readonly purged: boolean;
}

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
    // Said while the row is still here, with no title: the feed and search drop it from this.
    IssuesOps.emit(
      access,
      acting,
      "issues.deleted",
      IssuesOps.issueSubject(number),
      {},
      now,
    );
    IssuesSql.hideIssue(sql, number, acting.actor, now, until);
    AuditSql.entry(sql, {
      what: "issue",
      who: null,
      on: auditOn(access),
      before: { number, deleted: false },
      after: { number, deleted: true, restorableUntil: until },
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
    IssuesOps.emit(
      access,
      acting,
      "issues.undeleted",
      IssuesOps.issueSubject(number),
      {},
      now,
    );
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

export type { IssueDeleted as Deleted };
export { deleteIssue, restoreIssue, purgeIssue, readDeleted };
