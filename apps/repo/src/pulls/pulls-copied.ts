// Pull requests written as they were on GitHub (github-import), with their reviews and line comments, as
// issues-copied.ts writes issues: quietly, in the caller's transaction, and nothing the second time.
//
// - One merged or closed there comes with its conversation and none of its commits, which mostly aren't here:
//   it's let go of (let_go_at) from the start, so nothing asks for a commit githost doesn't have. They may come later,
//   in a hidden pack (commitsCame): kept from then on, and no clone is given them.
// - One still open there comes open where both its branches are here, at the tips they have here. Where they
//   aren't it doesn't come: its number stays kept, and it's never said to be closed.
//   Its code owners count as asked at that commit: a copy asks nobody, and the next push asks them.
// - No copied verdict counts toward a merge: nobody here gave it, so its act is nobody's.
import type { SqlStorage } from "@cloudflare/workers-types";
import { countItems } from "@githost/lib/row-meter-part";
import * as Acts from "../acts/acts.ts";
import type * as GithubRead from "../github-import/github-read.ts";
import * as IssuesCopied from "../issues/issues-copied.ts";
import type * as Issues from "../issues/issues.ts";
import { NOBODY } from "../issues/issues.ts";
import * as MergeSql from "../merge/merge-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { isEnded } from "../refs/refs.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsOps from "./pulls-ops.ts";
import * as PullsSql from "./pulls-sql.ts";
import * as Pulls from "./pulls.ts";

/**
 * How one went: as an issue does; open there with a branch that isn't here; or here, and open at a commit
 * other than GitHub's, since its branch is at another one here.
 */
type Put = IssuesCopied.Put | "elsewhere" | "moved";

interface Tips {
  readonly head: Repo.Oid;
  readonly base: Repo.Oid;
}

/** The commits its branches are at here, where both are here and it's a pull request githost could open. */
function tipsHere(
  sql: SqlStorage,
  repoId: number,
  pull: GithubRead.Pull,
): Tips | undefined {
  const refs = [pull.head.ref, pull.base.ref].map((r) => "refs/heads/" + r);
  // Saved work is nobody's branch.
  if (!pull.head.here || refs.some(isEnded)) return undefined;
  const [head, base] = refs.map((r) => RefsSql.select(sql, r)?.oid);
  if (
    head === undefined ||
    base === undefined ||
    PullsOps.carriesNothing(
      sql,
      { ref: pull.base.ref, oid: base, repoId },
      head,
    )
  )
    return undefined;
  const same = PullsSql.selectOpenPullsWithHead(sql, repoId, pull.head.ref, 1);
  return same.length > 0 ? undefined : { head, base };
}

/** A pull request and its issue part. Who closed or merged it comes with the issues (setCloser). */
function putPull(
  sql: SqlStorage,
  repoId: number,
  pull: GithubRead.Pull,
  known: Map<string, number>,
  now: Repo.Millis,
): Put {
  const { issue, head, base, mergedAt, mergedOid } = pull;
  const open = issue.state === "open";
  const tips = open ? tipsHere(sql, repoId, pull) : undefined;
  if (open && tips === undefined) {
    IssuesCopied.reserveThrough(sql, issue.number, true, issue.createdAt);
    return "elsewhere";
  }
  const merged =
    mergedAt !== null && mergedOid !== null
      ? { at: mergedAt, oid: mergedOid }
      : null;
  const put = IssuesCopied.putIssue(sql, issue, known, now, { merged });
  if (put !== "came") return put;
  const waiting: Pulls.WaitingOn = {
    kind: open ? "reviewers" : "nobody",
    accounts: [],
  };
  const at = tips ?? { head: head.oid, base: base.oid };
  sql.exec(
    "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, head_gone_at, base_ref, base_oid, draft, waiting_on, act, " +
      "merged_at, merged_by_id, merged_oid, let_go_at, let_go_why, commits_kept) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
    issue.number,
    head.ref,
    at.head,
    // A fork's branch may share a name with one here: it's a fork that isn't on githost, never this repository's.
    head.here ? repoId : Pulls.NEVER_HERE,
    head.here ? null : now,
    base.ref,
    at.base,
    pull.draft ? 1 : 0,
    JSON.stringify(waiting),
    Acts.NOBODY,
    merged?.at ?? null,
    merged === null ? null : NOBODY,
    merged?.oid ?? null,
    tips === undefined ? now : null,
    tips === undefined ? "copied" : null,
  );
  sql.exec(
    "INSERT INTO pull_revisions (number, revision, head_oid, base_oid, act, at) VALUES (?, 1, ?, ?, ?, ?)",
    issue.number,
    at.head,
    at.base,
    Acts.NOBODY,
    // When githost first had these commits as its head: a push from before then didn't merge it.
    tips === undefined ? issue.createdAt : now,
  );
  if (tips !== undefined) MergeSql.markOwnersAsked(sql, issue.number, at.head);
  return at.head === head.oid ? "came" : "moved";
}

/** Those copied without their commits, by number, after one and through another. */
interface Without {
  readonly after: number;
  readonly through: number;
}

/** A copied pull request that holds no commits here: what it stands on, on GitHub. */
interface Lacks {
  readonly number: number;
  readonly head: Repo.Oid;
  readonly base: Repo.Oid;
  readonly merged: Repo.Oid | undefined;
}

/** The first `limit` copied pull requests after number `after` whose commits aren't here. */
const selectWithout = (
  sql: SqlStorage,
  after: number,
  limit: number,
): readonly Lacks[] =>
  sql
    .exec<{
      number: number;
      head: string;
      base: string;
      merged: string | null;
    }>(
      "SELECT number, head_oid AS head, base_oid AS base, merged_oid AS merged FROM pulls " +
        "WHERE number > ? AND let_go_why = 'copied' ORDER BY number LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => ({ ...r, merged: r.merged ?? undefined }));

/** How many copied pull requests after `after`, through `through`, have no commits here. */
const countWithout = (
  sql: SqlStorage,
  after: number,
  through = Number.MAX_SAFE_INTEGER,
): number =>
  sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM pulls WHERE number > ? AND number <= ? AND let_go_why = 'copied'",
      after,
      through,
    )
    .one().n;

/**
 * The commits of these copied pull requests are here now, in a pack listed hidden in the same transaction: each one's
 * head, the commit it was compared with and its merge, with all they reach, since reclaim walks from every one of them.
 * Kept from now on, and given to no clone (packs/readable-ops.ts visibleQueries). Only among those asked for, `within`.
 * One whose commits somebody removed here stays without. None moved since it was asked for: it can't be pushed to or
 * reopened while it holds no commits. → how many there were.
 */
function commitsCame(
  sql: SqlStorage,
  numbers: readonly number[],
  within: Without,
): number {
  return sql
    .exec(
      "UPDATE pulls SET let_go_at = NULL, let_go_why = NULL, commits_apart = 1, " +
        // A fork that was never here lends nothing: what's stored is all there is, as when a fork is deleted.
        "head_kept_at = CASE WHEN head_repo_id = ? THEN head_gone_at END " +
        "WHERE number IN (SELECT value FROM json_each(?)) AND number > ? AND number <= ? AND let_go_why = 'copied' RETURNING number",
      Pulls.NEVER_HERE,
      JSON.stringify(numbers),
      within.after,
      within.through,
    )
    .toArray().length;
}

/** Who closed or merged a copied one: the list of pull requests doesn't say, and the list of issues does. */
function setCloser(sql: SqlStorage, issue: GithubRead.Issue): void {
  const by = IssuesCopied.outside(issue.closedBy);
  if (by === null || issue.state !== "closed") return;
  sql.exec(
    "UPDATE issues SET closed_by_outside = ? WHERE number = ? AND closed_by_id = 0 AND closed_by_outside IS NULL",
    by,
    issue.number,
  );
  sql.exec(
    "UPDATE pulls SET merged_by_outside = ? WHERE number = ? AND merged_by_id = 0 AND merged_by_outside IS NULL",
    by,
    issue.number,
  );
  sql.exec(
    "UPDATE issue_events SET actor_outside = ? WHERE number = ? AND actor_id = 0 AND actor_outside IS NULL AND event IN ('merged', 'closed')",
    by,
    issue.number,
  );
}

/** The copied pull requests among `numbers`, which their reviews and line comments go on. */
function here(sql: SqlStorage, numbers: readonly number[]): Set<number> {
  return new Set(
    sql
      .exec<{ number: number }>(
        // From pulls in order, so it reads one of each and stops (planned the other way, it reads every issue).
        "SELECT p.number FROM pulls p CROSS JOIN issues i ON i.number = p.number " +
          "WHERE p.number IN (SELECT value FROM json_each(?)) AND p.act = 0 AND i.author_id = 0",
        JSON.stringify([...new Set(numbers)]),
      )
      .toArray()
      .map((r) => r.number),
  );
}

/** A review, unless it's here. The review a line comment names is found by GitHub's id for it. */
function putReview(
  sql: SqlStorage,
  number: number,
  review: GithubRead.Review,
): boolean {
  if (
    sql.exec("SELECT 1 FROM reviews WHERE github_id = ?", review.id).toArray()
      .length > 0
  )
    return false;
  const id = PullsSql.nextId(sql, "review");
  sql.exec(
    "INSERT INTO reviews (review_id, number, author_id, author_outside, author_relation, act, state, body, revision, " +
      "commit_oid, submitted_at, updated_at, github_id) VALUES (?, ?, 0, ?, 'none', ?, ?, ?, 1, ?, ?, ?, ?)",
    id,
    number,
    IssuesCopied.outside(review.author ?? IssuesCopied.GHOST),
    Acts.NOBODY,
    review.state,
    review.body,
    review.commitOid,
    review.submittedAt,
    review.submittedAt,
    review.id,
  );
  // Its line comments came first, and were waiting for it: each a row more than the review's own.
  const { waiting } = sql
    .exec<{ waiting: number }>(
      "SELECT count(*) AS waiting FROM review_comments WHERE github_review = ?",
      review.id,
    )
    .one();
  countItems(waiting);
  sql.exec(
    "UPDATE review_comments SET review_id = ?, github_review = NULL WHERE github_review = ?",
    id,
    review.id,
  );
  // Its place in the timeline, which reads the review by this id. GitHub makes an empty review of every reply
  // on a line too: that one has nothing of its own to show, and the reply is in its thread.
  const empty =
    review.state === "COMMENTED" &&
    review.body === "" &&
    sql
      .exec(
        "SELECT 1 FROM review_comments WHERE review_id = ? AND in_reply_to IS NULL LIMIT 1",
        id,
      )
      .toArray().length === 0;
  if (!empty) {
    const data: Issues.EventData = {
      event: "reviewed",
      reviewId: id,
      state: review.state,
    };
    sql.exec(
      "INSERT INTO issue_events (number, event, actor_id, actor_outside, at, data) VALUES (?, ?, ?, ?, ?, ?)",
      number,
      data.event,
      NOBODY,
      IssuesCopied.outside(review.author ?? IssuesCopied.GHOST),
      review.submittedAt,
      JSON.stringify(data),
    );
  }
  return true;
}

/**
 * A comment on a line, unless it's here. Until its review comes, it's a comment of its own that keeps GitHub's
 * id for the review. A reply whose thread's first comment GitHub deleted starts the thread.
 */
function putLineComment(sql: SqlStorage, c: GithubRead.LineComment): boolean {
  if (
    sql
      .exec("SELECT 1 FROM review_comments WHERE github_id = ?", c.id)
      .toArray().length > 0
  )
    return false;
  const id = PullsSql.nextId(sql, "review-comment");
  const parent =
    c.inReplyTo === null
      ? undefined
      : sql
          .exec<{ id: number; root: number }>(
            "SELECT comment_id AS id, COALESCE(root_id, comment_id) AS root FROM review_comments WHERE github_id = ? AND number = ?",
            c.inReplyTo,
            c.number,
          )
          .toArray()[0];
  const review =
    c.review === null
      ? null
      : (sql
          .exec<{ id: number }>(
            "SELECT review_id AS id FROM reviews WHERE github_id = ?",
            c.review,
          )
          .toArray()[0]?.id ?? null);
  // A whole file's comment has no line; githost keeps that as line 0 (WHOLE_FILE).
  const whole = c.originalLine === null;
  sql.exec(
    "INSERT INTO review_comments (comment_id, number, review_id, author_id, author_outside, author_relation, body, path, " +
      "line, side, start_line, start_side, commit_oid, original_commit_oid, original_line, original_start_line, diff_hunk, " +
      "in_reply_to, root_id, created_at, updated_at, github_id, github_review) " +
      "VALUES (?, ?, ?, 0, ?, 'none', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    c.number,
    review,
    IssuesCopied.outside(c.author ?? IssuesCopied.GHOST),
    c.body,
    c.path,
    whole ? 0 : c.line,
    c.side,
    c.startLine,
    c.startSide,
    c.commitOid,
    c.originalCommitOid,
    c.originalLine ?? 0,
    c.originalStartLine,
    c.hunk,
    parent?.id ?? null,
    parent?.root ?? id,
    c.createdAt,
    c.updatedAt === c.createdAt ? null : c.updatedAt,
    c.id,
    review === null ? c.review : null,
  );
  if (parent === undefined)
    sql.exec(
      "INSERT INTO review_threads (root_id, number, live_count) VALUES (?, ?, 1)",
      id,
      c.number,
    );
  else
    sql.exec(
      "UPDATE review_threads SET live_count = live_count + 1 WHERE root_id = ?",
      parent.root,
    );
  return true;
}

/** A copied pull request with conversations on its lines, and how many. */
interface Threads {
  readonly number: number;
  readonly threads: number;
}

const COPIED_THREADS =
  "FROM review_threads t JOIN review_comments c ON c.comment_id = t.root_id WHERE c.github_id IS NOT NULL";

/** The next `most` pull requests after `number` whose conversations were copied. */
const threadsAfter = (
  sql: SqlStorage,
  number: number,
  most: number,
): readonly Threads[] =>
  sql
    .exec<{ number: number; threads: number }>(
      `SELECT t.number AS number, COUNT(*) AS threads ${COPIED_THREADS} AND t.number > ? GROUP BY t.number ORDER BY t.number LIMIT ?`,
      number,
      most,
    )
    .toArray();

/** How many conversations were copied, in the pull requests after `number`. */
const countThreadsAfter = (sql: SqlStorage, number: number): number =>
  sql
    .exec<{ n: number }>(
      `SELECT COUNT(*) AS n ${COPIED_THREADS} AND t.number > ?`,
      number,
    )
    .one().n;

/** How many conversations are marked as resolved on GitHub. */
const countResolvedThere = (sql: SqlStorage): number =>
  sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM review_threads WHERE resolved_outside IS NOT NULL",
    )
    .one().n;

/** The conversation GitHub's comment `id` is in, resolved there by `by`: marked so, unless somebody has settled it here. */
function markResolved(
  sql: SqlStorage,
  id: number,
  by: GithubRead.Person | null,
): void {
  sql.exec(
    "UPDATE review_threads SET resolved_outside = ? WHERE resolved_at IS NULL AND root_id = " +
      "(SELECT COALESCE(root_id, comment_id) FROM review_comments WHERE github_id = ?)",
    IssuesCopied.outside(by ?? IssuesCopied.GHOST),
    id,
  );
}

/** The copied pull request after `number`, whose reviews are read next; undefined after the last. */
const nextAfter = (sql: SqlStorage, number: number): number | undefined =>
  sql
    .exec<{ number: number }>(
      // From pulls in order, so it reads one of each and stops (planned the other way, it reads every issue).
      "SELECT p.number FROM pulls p CROSS JOIN issues i ON i.number = p.number " +
        "WHERE p.number > ? AND p.act = 0 AND i.author_id = 0 ORDER BY p.number LIMIT 1",
      number,
    )
    .toArray()[0]?.number;

export type { Put, Threads };
export {
  commitsCame,
  countResolvedThere,
  countThreadsAfter,
  countWithout,
  here,
  nextAfter,
  markResolved,
  putLineComment,
  putPull,
  putReview,
  selectWithout,
  setCloser,
  threadsAfter,
};
