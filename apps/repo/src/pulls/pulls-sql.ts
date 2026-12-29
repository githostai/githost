// The pulls aspect's tables (migrations/pulls). Only this module writes them. Every cursor is
// read, so no RETURNING is left unread to break the next transaction. Tables hold no repo_id: the
// Domain is the repository, so reads fill `repoId` from the caller.
//
// Pending reviews and their comments live in their own tables and are read only by the functions
// named `pending…`, which take their author: nothing else (lists, counts, threads, the merge gate,
// events) can show a draft to anyone else.
import { isBuiltinBot } from "@githost/directory/read";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import { rank, ROLES } from "../repo/actions.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0015 from "../../migrations/pulls/0015-tables.sql";
import migration0016 from "../../migrations/pulls/0016-roots-log.sql";
import migration0017 from "../../migrations/pulls/0017-review-counts.sql";
import migration0018 from "../../migrations/pulls/0018-gone-heads.sql";
import migration0019 from "../../migrations/pulls/0019-commits.sql";
import migration0020 from "../../migrations/pulls/0020-maintainers-act.sql";
import migration0021 from "../../migrations/pulls/0021-comment-acts.sql";
import migration0022 from "../../migrations/pulls/0022-maintainer-can-modify.sql";
import migration0023 from "../../migrations/pulls/0023-applied-as.sql";
import migration0024 from "../../migrations/pulls/0024-lines-follow.sql";
import migration0025 from "../../migrations/pulls/0025-comments-changed.sql";
import migration0026 from "../../migrations/pulls/0026-base-told.sql";
import migration0027 from "../../migrations/pulls/0027-outside.sql";
import migration0028 from "../../migrations/pulls/0028-apart.sql";
import migration0029 from "../../migrations/pulls/0029-resolved-outside.sql";
import type * as Forks from "../forks/forks.ts";
import * as ForksSql from "../forks/forks-sql.ts";
import * as CommentOrder from "../issues/comment-order.ts";
import * as IssuesReach from "../issues/issues-reach.ts";
import * as Issues from "../issues/issues.ts";
import * as IssuesListSql from "../issues/issues-list-sql.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import { outsiderOf, storedOutside } from "../issues/outside.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Reach from "../tenant/reach/reach.ts";
import * as Pulls from "./pulls.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";

const pullsMigrations: readonly Migration[] = [
  { aspect: "pulls", version: 15, name: "tables", sql: migration0015 },
  { aspect: "pulls", version: 16, name: "roots-log", sql: migration0016 },
  { aspect: "pulls", version: 17, name: "review-counts", sql: migration0017 },
  { aspect: "pulls", version: 18, name: "gone-heads", sql: migration0018 },
  { aspect: "pulls", version: 19, name: "commits", sql: migration0019 },
  { aspect: "pulls", version: 20, name: "maintainers-act", sql: migration0020 },
  { aspect: "pulls", version: 21, name: "comment-acts", sql: migration0021 },
  {
    aspect: "pulls",
    version: 22,
    name: "maintainer-can-modify",
    sql: migration0022,
  },
  { aspect: "pulls", version: 23, name: "applied-as", sql: migration0023 },
  { aspect: "pulls", version: 24, name: "lines-follow", sql: migration0024 },
  {
    aspect: "pulls",
    version: 25,
    name: "comments-changed",
    sql: migration0025,
  },
  { aspect: "pulls", version: 26, name: "base-told", sql: migration0026 },
  { aspect: "pulls", version: 27, name: "outside", sql: migration0027 },
  { aspect: "pulls", version: 28, name: "apart", sql: migration0028 },
  {
    aspect: "pulls",
    version: 29,
    name: "resolved-outside",
    sql: migration0029,
  },
];

/** The aspect's versions table (@githost/lib/versions). */
const VERSIONS_TABLE = "pulls_versions";

/** A merge made here, by an account: one copied from GitHub is written as it was there. */
type MergedHere = Pulls.Merged & { readonly by: Repo.Actor };

// ---- rows ----

type PullRow = {
  readonly number: number;
  readonly headRef: string;
  readonly headOid: string;
  readonly headRepoId: number;
  readonly headGoneAt: number | null;
  /** When a deleted fork's head came to be stored here (markHeadKept). */
  readonly headKeptAt: number | null;
  readonly baseRef: string;
  readonly baseOid: string;
  readonly draft: number;
  /** The act by which its author let the base's maintainers push to its branch; null: they haven't. */
  readonly maintainersAct: Acts.Id | null;
  readonly revision: number;
  readonly decision: string;
  readonly mergedAt: number | null;
  readonly mergedById: number | null;
  readonly mergedByOwnerId: number | null;
  readonly mergedByOutside: string | null;
  readonly mergedOid: string | null;
  readonly mergeMethod: string | null;
  readonly factsHead: string | null;
  readonly mergeable: string;
  readonly rebaseable: number | null;
  readonly commits: number | null;
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly changedFiles: number | null;
  readonly waitingOn: string;
  readonly version: number;
  /** A proposal's topic (a refs/for push opened it; head_ref is ''); null for a branch's pull. */
  readonly topic: string | null;
  /** The act that opened it (acts). */
  readonly act: Acts.Id;
  readonly commitsGone: Pulls.CommitsGone | null;
};

/** repo.epoch_base, which a recovery to an earlier moment raises (repo-sql.ts recoverRepo). */
const EPOCH_BASE = "(SELECT epoch_base FROM repo)";

/**
 * Whether pull `p`'s author lets maintainers push to its branch: they said so, and not before a recovery.
 * They may have taken it back since the moment it went back to, and the fork didn't go back with it.
 */
const MAINTAINED =
  "(p.maintainers_act IS NOT NULL AND p.maintainers_base = " + EPOCH_BASE + ")";

const PULL_COLUMNS =
  "p.number, p.head_ref AS headRef, p.head_oid AS headOid, p.head_repo_id AS headRepoId, " +
  "p.head_gone_at AS headGoneAt, p.head_kept_at AS headKeptAt, p.base_ref AS baseRef, p.base_oid AS baseOid, p.draft, " +
  "CASE WHEN " +
  MAINTAINED +
  " THEN p.maintainers_act END AS maintainersAct, p.revision, p.decision, p.merged_at AS mergedAt, " +
  "p.merged_by_id AS mergedById, p.merged_by_owner_id AS mergedByOwnerId, p.merged_by_outside AS mergedByOutside, p.merged_oid AS mergedOid, " +
  "p.merge_method AS mergeMethod, p.facts_head AS factsHead, p.mergeable, p.rebaseable, p.commits, " +
  "p.additions, p.deletions, p.changed_files AS changedFiles, p.waiting_on AS waitingOn, p.version, p.topic, " +
  "p.act, CASE WHEN p.let_go_at IS NOT NULL THEN COALESCE(p.let_go_why, 'removed') END AS commitsGone";

type ReviewRow = {
  readonly reviewId: number;
  readonly number: number;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorVia: string | null;
  readonly authorViaApp: number | null;
  readonly authorOutside: string | null;
  readonly authorRelation: string;
  readonly state: string;
  readonly body: string;
  readonly revision: number;
  readonly commitOid: string;
  readonly teams: string;
  readonly submittedAt: number;
  readonly version: number;
  readonly reach: string | null;
  readonly act: number;
};

const REVIEW_COLUMNS =
  "review_id AS reviewId, number, author_id AS authorId, author_owner_id AS authorOwnerId, " +
  "author_via AS authorVia, author_via_app AS authorViaApp, author_outside AS authorOutside, author_relation AS authorRelation, state, body, revision, commit_oid AS commitOid, teams, " +
  "submitted_at AS submittedAt, version, reach, act";

/**
 * What a comment on a whole file stores for its line, in review_comments (line, original_line) and
 * pending_comments (line): no diff has a line 0. A review comment's `line` is still NULL once it's
 * outdated, as a line's is. Only this file sees it: everything else reads and writes null for a file.
 */
const WHOLE_FILE = 0;

function storedLine(line: number | null): number {
  return line ?? WHOLE_FILE;
}

/** A stored line as the types have it: null for a whole file (and an outdated line, null already). */
function lineOf(stored: number | null): number | null {
  return stored === WHOLE_FILE ? null : stored;
}

type ReviewCommentRow = {
  readonly commentId: number;
  readonly number: number;
  readonly reviewId: number | null;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorVia: string | null;
  readonly authorViaApp: number | null;
  readonly authorOutside: string | null;
  readonly authorRelation: string;
  readonly body: string;
  readonly path: string;
  readonly line: number | null;
  readonly side: string;
  readonly startLine: number | null;
  readonly startSide: string | null;
  readonly commitOid: string;
  readonly originalCommitOid: string;
  readonly originalLine: number;
  readonly originalStartLine: number | null;
  readonly diffHunk: string;
  readonly inReplyTo: number | null;
  readonly createdAt: number;
  readonly updatedAt: number | null;
  readonly deletedAt: number | null;
  readonly version: number;
  readonly reach: string | null;
  readonly act: number | null;
  readonly threadResolved: number | null;
  readonly appliedOid: string | null;
};

const COMMENT_COLUMNS =
  "comment_id AS commentId, number, review_id AS reviewId, author_id AS authorId, " +
  "author_owner_id AS authorOwnerId, author_via AS authorVia, author_via_app AS authorViaApp, author_outside AS authorOutside, author_relation AS authorRelation, body, path, line, side, " +
  "start_line AS startLine, start_side AS startSide, commit_oid AS commitOid, " +
  "original_commit_oid AS originalCommitOid, original_line AS originalLine, " +
  "original_start_line AS originalStartLine, diff_hunk AS diffHunk, in_reply_to AS inReplyTo, " +
  "created_at AS createdAt, updated_at AS updatedAt, deleted_at AS deletedAt, version, reach, act, applied_oid AS appliedOid, " +
  "(SELECT t.resolved_at IS NOT NULL OR t.resolved_outside IS NOT NULL FROM review_threads t " +
  "WHERE t.root_id = COALESCE(review_comments.root_id, review_comments.comment_id)) AS threadResolved";

type PendingReviewRow = {
  readonly reviewId: number;
  readonly number: number;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly body: string;
  readonly commitOid: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

type PendingCommentRow = {
  readonly commentId: number;
  readonly reviewId: number;
  readonly body: string;
  readonly path: string;
  readonly line: number;
  readonly side: string;
  readonly startLine: number | null;
  readonly startSide: string | null;
  readonly commitOid: string;
  readonly inReplyTo: number | null;
  readonly diffHunk: string;
};

// ---- conversions ----

const METHODS: readonly Pulls.MergedMethod[] = [
  "merge",
  "squash",
  "rebase",
  "push",
];
const MERGEABLE: readonly Pulls.Mergeable[] = [
  "clean",
  "conflicting",
  "unknown",
];
const REVIEW_STATES: readonly Pulls.ReviewState[] = [
  "PENDING",
  "COMMENTED",
  "APPROVED",
  "CHANGES_REQUESTED",
  "DISMISSED",
];
const RELATIONS: readonly Issues.AuthorRelation[] = [
  "owner",
  "member",
  "collaborator",
  "contributor",
  "first-time",
  "none",
];
const WAITING_KINDS: readonly Pulls.WaitingOn["kind"][] = [
  "author",
  "reviewers",
  "merger",
  "nobody",
];

function oneOf<T extends string>(
  values: readonly T[],
  v: string | null,
  fallback: T,
): T {
  return values.find((x) => x === v) ?? fallback;
}

function side(v: string | null): Pulls.DiffSide {
  return v === "LEFT" ? "LEFT" : "RIGHT";
}

function sideOrNull(v: string | null): Pulls.DiffSide | null {
  return v === null ? null : side(v);
}

function actorOf(
  id: number,
  ownerId: number | null,
  via: string | null = null,
  viaApp: number | null = null,
): Repo.Actor {
  return via === null || viaApp === null
    ? { accountId: id, ownerId }
    : { accountId: id, ownerId, via, viaApp };
}

function numbersIn(json: string): number[] {
  const parsed: unknown = JSON.parse(json);
  return Array.isArray(parsed)
    ? parsed.filter((x): x is number => typeof x === "number")
    : [];
}

/** The stored waiting-on: written by updatePull from a typed WaitingOn. */
function waitingOnOf(json: string): Pulls.WaitingOn {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null)
    return { kind: "reviewers", accounts: [] };
  const kind: unknown = Reflect.get(parsed, "kind");
  const accounts: unknown = Reflect.get(parsed, "accounts");
  return {
    kind: oneOf(
      WAITING_KINDS,
      typeof kind === "string" ? kind : null,
      "reviewers",
    ),
    accounts: Array.isArray(accounts)
      ? accounts.filter((x): x is number => typeof x === "number")
      : [],
  };
}

/** The author's move and whose review made it theirs, as the stored waiting-on has them. */
function authorsMoveOf(json: string): {
  readonly move: Pulls.AuthorsMove | null;
  readonly by: number | null;
} {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null)
    return { move: null, by: null };
  const move: unknown = Reflect.get(parsed, "yours");
  const by: unknown = Reflect.get(parsed, "yoursBy");
  return {
    move: move === "changes" || move === "approved" ? move : null,
    by: typeof by === "number" ? by : null,
  };
}

/** The head whose conflict its author was told of, as the stored waiting-on has it. */
function toldConflictOf(json: string): Repo.Oid | undefined {
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const head: unknown = Reflect.get(parsed, "conflict");
  return typeof head === "string" ? head : undefined;
}

function fromReviewRow(repoId: number, row: ReviewRow): Pulls.ReviewVal {
  return {
    repoId,
    reviewId: row.reviewId,
    pull: row.number,
    author:
      outsiderOf(row.authorOutside) ??
      actorOf(row.authorId, row.authorOwnerId, row.authorVia, row.authorViaApp),
    authorRelation: oneOf(RELATIONS, row.authorRelation, "none"),
    state: oneOf(REVIEW_STATES, row.state, "COMMENTED"),
    body: row.body,
    commitOid: row.commitOid,
    revision: row.revision > 0 ? row.revision : null,
    submittedAt: row.submittedAt,
    version: String(row.version),
    ...reachField(row.reach),
    act: row.act,
  };
}

/** A review's or comment's `reach`: present only when it asked an agent to look now. */
function reachField(stored: string | null): {
  readonly reach?: readonly Issues.ReachMark[];
} {
  const reach = IssuesReach.marksOf(stored);
  return reach.length === 0 ? {} : { reach };
}

function fromCommentRow(
  sql: SqlStorage,
  repoId: number,
  row: ReviewCommentRow,
): Pulls.ReviewCommentVal {
  return {
    repoId,
    commentId: row.commentId,
    pull: row.number,
    reviewId: row.reviewId,
    author:
      outsiderOf(row.authorOutside) ??
      actorOf(row.authorId, row.authorOwnerId, row.authorVia, row.authorViaApp),
    authorRelation: oneOf(RELATIONS, row.authorRelation, "none"),
    body: row.body,
    path: row.path,
    subject: row.originalLine === WHOLE_FILE ? "file" : "line",
    outdated: row.line === null,
    line: lineOf(row.line),
    side: side(row.side),
    startLine: row.startLine,
    startSide: sideOrNull(row.startSide),
    // The latest commit its line applies to (GitHub's commit_id): a comment on an issue since moved
    // the head and not the line. One whose line a push outdated stays where it was.
    commitOid: row.commitOid,
    originalCommitOid: row.originalCommitOid,
    originalLine: lineOf(row.originalLine),
    originalStartLine: row.originalStartLine,
    diffHunk: row.diffHunk,
    inReplyTo: row.inReplyTo,
    threadResolved: row.threadResolved === 1,
    ...(row.appliedOid === null ? {} : { applied: row.appliedOid }),
    reactions: IssuesSql.selectReactionCounts(
      sql,
      "review-comment",
      row.commentId,
    ),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: String(row.version),
    ...reachField(row.reach),
    ...(row.act === null ? {} : { act: row.act }),
  };
}

// ---- ids ----

/** The next id in a sequence a table shares with its pending twin. */
function nextId(sql: SqlStorage, name: "review" | "review-comment"): number {
  return sql
    .exec<{ id: number }>(
      "UPDATE pull_sequences SET last = last + 1 WHERE name = ? RETURNING last AS id",
      name,
    )
    .one().id;
}

// ---- pulls ----

/** What a new pull row holds; its number comes from IssuesSql.allocateNumber with its issue part. */
type PullInsert = {
  readonly number: number;
  readonly head: Pulls.Branch;
  readonly base: Pulls.Branch;
  readonly draft: boolean;
  /** Its author, opening it, lets the base's maintainers push to its branch. */
  readonly maintainerCanModify: boolean;
  readonly waitingOn: Pulls.WaitingOn;
  /** The act that opens it. */
  readonly act: Acts.Def;
  /** A proposal's topic (its head ref is ''); null for a branch's pull. */
  readonly topic: string | null;
};

function insertPull(sql: SqlStorage, pull: PullInsert): void {
  const act = ActsSql.put(sql, pull.act);
  sql
    .exec(
      "INSERT INTO pulls (number, head_ref, head_oid, head_repo_id, base_ref, base_oid, draft, " +
        "maintainers_act, maintainers_base, waiting_on, act, topic) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, " +
        (pull.maintainerCanModify ? EPOCH_BASE : "NULL") +
        ", ?, ?, ?) RETURNING number",
      pull.number,
      pull.head.ref,
      pull.head.oid,
      pull.head.repoId,
      pull.base.ref,
      pull.base.oid,
      pull.draft ? 1 : 0,
      pull.maintainerCanModify ? act : null,
      JSON.stringify(pull.waitingOn),
      act,
      pull.topic,
    )
    .toArray();
}

/**
 * The newest open proposal `authorId` made to `baseRef` with `topic`: the one a push to refs/for
 * updates. One indexed read.
 */
function selectOpenProposal(
  sql: SqlStorage,
  authorId: number,
  baseRef: string,
  topic: string,
): number | undefined {
  return sql
    .exec<{ number: number }>(
      "SELECT p.number FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.base_ref = ? AND p.topic = ? AND i.author_id = ? AND i.state = 'open' " +
        "AND p.merged_at IS NULL ORDER BY p.number DESC LIMIT 1",
      baseRef,
      topic,
      authorId,
    )
    .toArray()[0]?.number;
}

/** The act that opened pull `number`; nobody's for no such pull. */
function selectAct(sql: SqlStorage, number: number): Acts.Id {
  return (
    sql
      .exec<{ act: number }>("SELECT act FROM pulls WHERE number = ?", number)
      .toArray()[0]?.act ?? Acts.NOBODY
  );
}

type PullRowKey = { readonly number: number };

/** The fields of the pull row a write may change; each undefined one is left alone. */
type PullUpdate = PullRowKey & {
  readonly headOid?: Repo.Oid | undefined;
  readonly headGoneAt?: Repo.Millis | null | undefined;
  readonly base?: Pulls.Branch | undefined;
  readonly draft?: boolean | undefined;
  /** The author's act that lets the base's maintainers push to its branch; null: no longer. */
  readonly maintainers?: Acts.Def | null | undefined;
  readonly revision?: number | undefined;
  readonly decision?: "none" | "approved" | "changes_requested" | undefined;
  readonly merged?: MergedHere | undefined;
  readonly facts?: Pulls.Facts | undefined;
  readonly waitingOn?: Pulls.StoredWaitingOn | undefined;
};

/** Change the pull row; bumps its version. */
function updatePull(sql: SqlStorage, update: PullUpdate): void {
  const columns: string[] = [];
  const values: (string | number | null)[] = [];
  if (update.headOid !== undefined) {
    columns.push("head_oid = ?");
    values.push(update.headOid);
  }
  if (update.headGoneAt !== undefined) {
    columns.push("head_gone_at = ?");
    values.push(update.headGoneAt);
  }
  if (update.base !== undefined) {
    columns.push("base_ref = ?", "base_oid = ?");
    values.push(update.base.ref, update.base.oid);
  }
  // The size was this head's against this base: unknown again until the engine counts the new one.
  if (update.headOid !== undefined || update.base !== undefined)
    columns.push(
      "commits = NULL",
      "additions = NULL",
      "deletions = NULL",
      "changed_files = NULL",
    );
  if (update.draft !== undefined) {
    columns.push("draft = ?");
    values.push(update.draft ? 1 : 0);
  }
  if (update.maintainers !== undefined) {
    columns.push("maintainers_act = ?", "maintainers_base = " + EPOCH_BASE);
    values.push(
      update.maintainers === null ? null : ActsSql.put(sql, update.maintainers),
    );
  }
  if (update.revision !== undefined) {
    columns.push("revision = ?");
    values.push(update.revision);
  }
  if (update.decision !== undefined) {
    columns.push("decision = ?");
    values.push(update.decision);
  }
  if (update.merged !== undefined) {
    columns.push(
      "merged_at = ?",
      "merged_by_id = ?",
      "merged_by_owner_id = ?",
      "merged_oid = ?",
      "merge_method = ?",
    );
    values.push(
      update.merged.at,
      update.merged.by.accountId,
      update.merged.by.ownerId,
      update.merged.oid,
      update.merged.method,
    );
  }
  if (update.facts !== undefined) {
    columns.push(
      "facts_head = ?",
      "mergeable = ?",
      "rebaseable = ?",
      "commits = ?",
      "additions = ?",
      "deletions = ?",
      "changed_files = ?",
    );
    values.push(
      update.facts.head,
      update.facts.mergeable,
      update.facts.rebaseable === null ? null : update.facts.rebaseable ? 1 : 0,
      update.facts.commits,
      update.facts.additions,
      update.facts.deletions,
      update.facts.changedFiles,
    );
  }
  if (update.waitingOn !== undefined) {
    columns.push("waiting_on = ?");
    values.push(JSON.stringify(update.waitingOn));
  }
  columns.push("version = version + 1");
  sql
    .exec(
      "UPDATE pulls SET " +
        columns.join(", ") +
        " WHERE number = ? RETURNING number",
      ...values,
      update.number,
    )
    .toArray();
}

function selectPullRow(sql: SqlStorage, number: number): PullRow | undefined {
  return sql
    .exec<PullRow>(
      "SELECT " + PULL_COLUMNS + " FROM pulls p WHERE p.number = ?",
      number,
    )
    .toArray()[0];
}

/**
 * Why pull `number`'s head can't be read or merged here, or null: its fork was deleted and the base
 * kept no copy of the head (Pulls.HEAD_GONE). One local read.
 */
function headGoneWhy(
  sql: SqlStorage,
  repoId: number,
  number: number,
): string | null {
  const row = selectPullRow(sql, number);
  if (
    row === undefined ||
    row.headRepoId === repoId ||
    row.headGoneAt === null ||
    row.headKeptAt !== null ||
    // Said as what it is, with 410: no fork's owner can bring these back.
    row.commitsGone !== null
  )
    return null;
  return ForksSql.selectHeadCopy(sql, number, row.headOid).oid === row.headOid
    ? null
    : Pulls.HEAD_GONE;
}

/** The reviews' outcome: the decisive verdict at the current head, else whether anyone reviewed. */
function reviewStateOf(
  row: PullRow,
  reviews: number,
): Pulls.ReviewStateSummary {
  if (row.decision === "approved") return "approved";
  if (row.decision === "changes_requested") return "changes_requested";
  return reviews > 0 ? "commented" : "none";
}

function fromPullRow(
  sql: SqlStorage,
  repoId: number,
  row: PullRow,
  issue: Issues.Val,
  withSessions: boolean,
): Pulls.Stored {
  const current = row.factsHead === row.headOid;
  const reviewers = selectReviewers(sql, row.number);
  const counts = selectReviewCounts(sql, row.number);
  return {
    repoId,
    number: row.number,
    head: {
      // A proposal has no branch: its head is named as fetch serves it.
      ref: row.topic === null ? row.headRef : Pulls.proposalRef(row.number),
      oid: row.headOid,
      repoId: row.headRepoId,
      goneAt: row.headGoneAt,
    },
    headCopy:
      row.headRepoId === repoId
        ? null
        : {
            ...ForksSql.selectHeadCopy(sql, row.number, row.headOid),
            // Stored here as its fork went, whatever an earlier copy said.
            ...(row.headKeptAt === null ? {} : { missing: null }),
          },
    base: { ref: row.baseRef, oid: row.baseOid, repoId },
    ...(row.commitsGone === null ? {} : { commitsGone: row.commitsGone }),
    draft: row.draft !== 0,
    maintainerCanModify: row.maintainersAct !== null,
    issue,
    merged:
      row.mergedAt === null || row.mergedById === null || row.mergedOid === null
        ? null
        : {
            at: row.mergedAt,
            by:
              outsiderOf(row.mergedByOutside) ??
              actorOf(row.mergedById, row.mergedByOwnerId),
            oid: row.mergedOid,
            method: oneOf(METHODS, row.mergeMethod, "merge"),
          },
    mergeable: current ? oneOf(MERGEABLE, row.mergeable, "unknown") : "unknown",
    rebaseable:
      current && row.rebaseable !== null ? row.rebaseable !== 0 : null,
    reviewState: reviewStateOf(row, counts.reviews),
    waitingOn: waitingOnOf(row.waitingOn),
    requestedReviewers: reviewers.accounts,
    requestedTeams: reviewers.teams,
    authorRelation: issue.authorRelation,
    commits: row.commits,
    additions: row.additions,
    deletions: row.deletions,
    changedFiles: row.changedFiles,
    revision: row.revision,
    reviewComments: counts.comments,
    sessions: withSessions ? selectSessions(sql, row.number) : null,
    sessionsTotal: withSessions
      ? ProvenanceSql.pullSessionsTotal(sql, row.number)
      : null,
    version: String(row.version) + "." + issue.version,
  };
}

/** A pull request's reviews (not the dismissed) and live line comments, as triggers keep them: one row. */
function selectReviewCounts(
  sql: SqlStorage,
  number: number,
): { readonly reviews: number; readonly comments: number } {
  return (
    sql
      .exec<{ reviews: number; comments: number }>(
        "SELECT reviews, comments FROM pull_review_counts WHERE number = ?",
        number,
      )
      .toArray()[0] ?? { reviews: 0, comments: 0 }
  );
}

/** The whole stored pull, with its issue part and sessions. */
function selectPull(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Pulls.Stored | undefined {
  const row = selectPullRow(sql, number);
  const issue = IssuesSql.select(sql, repoId, number);
  return row === undefined || issue === undefined
    ? undefined
    : fromPullRow(sql, repoId, row, issue, true);
}

/**
 * One page of pulls matching `query`, at most `limit`: which they are is issues-list-sql.ts's. Sessions
 * are left out (null), as GitHub's lists leave out per-pull detail.
 */
function selectPulls(
  sql: SqlStorage,
  repoId: number,
  query: Pulls.Query,
  limit: number,
  skip = 0,
): Issues.List<Pulls.Stored> {
  const filters: IssuesListSql.ListFilter[] = [];
  if (query.head !== undefined) {
    const { head } = query;
    filters.push({
      test: "EXISTS (SELECT 1 FROM pulls p WHERE p.number = i.number AND p.head_repo_id = ? AND p.head_ref = ?)",
      values: [head.repoId, head.ref],
      within: [
        {
          query:
            "SELECT number FROM pulls WHERE head_repo_id = ? AND head_ref = ?",
          values: [head.repoId, head.ref],
        },
      ],
    });
  }
  if (query.base !== undefined)
    filters.push({
      test: "EXISTS (SELECT 1 FROM pulls p WHERE p.number = i.number AND p.base_ref = ?)",
      values: [query.base],
      within: [
        {
          query: "SELECT number FROM pulls WHERE base_ref = ?",
          values: [query.base],
        },
      ],
    });
  const { numbers, next, counts } = IssuesListSql.list(
    sql,
    {
      of: "pulls",
      numbers: query.numbers,
      filters,
      state: query.state ?? "open",
      sort: query.sort ?? "created",
      direction: query.direction ?? "desc",
      cursor: query.cursor,
    },
    limit,
    skip,
  );
  const rows = new Map(
    sql
      .exec<PullRow>(
        "SELECT " +
          PULL_COLUMNS +
          " FROM json_each(?) n CROSS JOIN pulls p ON p.number = n.value",
        JSON.stringify(numbers),
      )
      .toArray()
      .map((row) => [row.number, row]),
  );
  return {
    items: numbers.flatMap((number) => {
      const row = rows.get(number);
      const issue = IssuesSql.select(sql, repoId, number);
      return row === undefined || issue === undefined
        ? []
        : [fromPullRow(sql, repoId, row, issue, false)];
    }),
    next,
    counts,
  };
}

/** The open pulls whose head is `ref` in repository `headRepoId`: a push moves each. */
function selectOpenPullsWithHead(
  sql: SqlStorage,
  headRepoId: number,
  ref: string,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT p.number FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.head_repo_id = ? AND p.head_ref = ? AND i.state = 'open' ORDER BY p.number LIMIT ?",
      headRepoId,
      ref,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/** The newest open pull from `ref` of fork `headRepoId` whose author lets maintainers push there, and that act. */
function selectMaintained(
  sql: SqlStorage,
  headRepoId: number,
  ref: string,
): { readonly number: number; readonly act: Acts.Id } | undefined {
  return sql
    .exec<{ number: number; act: number }>(
      "SELECT p.number, p.maintainers_act AS act FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.head_repo_id = ? AND p.head_ref = ? AND i.state = 'open' AND " +
        MAINTAINED +
        " " +
        "ORDER BY p.number DESC LIMIT 1",
      headRepoId,
      ref,
    )
    .toArray()[0];
}

/**
 * The open pulls from fork `headRepoId` whose author lets maintainers push to their branch, newest first, of
 * the newest `most` that ever did, and whether there were more to look through.
 */
function selectAllowing(
  sql: SqlStorage,
  headRepoId: number,
  most: number,
): { readonly pulls: readonly Forks.Allowing[]; readonly more: boolean } {
  const rows = sql
    .exec<{ number: number; branch: string; open: number }>(
      "SELECT p.number, p.head_ref AS branch, i.state = 'open' AS open " +
        "FROM (SELECT number, head_ref FROM pulls p WHERE head_repo_id = ? AND " +
        MAINTAINED +
        " ORDER BY number DESC LIMIT ?) p JOIN issues i ON i.number = p.number ORDER BY p.number DESC",
      headRepoId,
      most + 1,
    )
    .toArray();
  return {
    pulls: rows
      .slice(0, most)
      .flatMap(({ number, branch, open }) =>
        open === 0 ? [] : [{ number, branch }],
      ),
    more: rows.length > most,
  };
}

/** The newest pull from this repository's branch `ref`, open or not. */
function selectNewestFrom(
  sql: SqlStorage,
  repoId: number,
  ref: string,
): number | undefined {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM pulls WHERE head_repo_id = ? AND head_ref = ? ORDER BY number DESC LIMIT 1",
      repoId,
      ref,
    )
    .toArray()[0]?.number;
}

/** The newest merged pull whose head was this repository's branch `ref` at `oid`, and the base it merged into. */
function selectMergedFrom(
  sql: SqlStorage,
  repoId: number,
  ref: string,
  oid: Repo.Oid,
): { readonly number: number; readonly baseRef: string } | undefined {
  return sql
    .exec<{ number: number; baseRef: string }>(
      "SELECT number, base_ref AS baseRef FROM pulls " +
        "WHERE head_repo_id = ? AND head_ref = ? AND head_oid = ? AND merged_at IS NOT NULL ORDER BY number DESC LIMIT 1",
      repoId,
      ref,
      oid,
    )
    .toArray()[0];
}

/** Pulls headed in repository `headRepoId` marked head-gone (`gone`), or not, by number, at most `limit`. */
function selectPullsHeadedIn(
  sql: SqlStorage,
  headRepoId: number,
  gone: boolean,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      `SELECT number FROM pulls WHERE head_repo_id = ? AND head_gone_at IS ${gone ? "NOT NULL" : "NULL"} ORDER BY number LIMIT ?`,
      headRepoId,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * A head-gone pull's head is among this repository's own packs now (migrations/pulls 0014): its
 * refs/pull/<n>/head is advertised again. Not a change anyone sees on the pull, so no version bump.
 */
function markHeadKept(sql: SqlStorage, number: number, now: Repo.Millis): void {
  sql.exec(
    "UPDATE pulls SET head_kept_at = ? WHERE number = ? AND head_kept_at IS NULL",
    now,
    number,
  );
}

/** The fork is back: its next heads are stored by copies, so nothing says they're kept already. */
function clearHeadKept(sql: SqlStorage, number: number): void {
  sql.exec("UPDATE pulls SET head_kept_at = NULL WHERE number = ?", number);
}

/**
 * The first pull after `after` (by number) whose head repository `headRepoId` was deleted, and whose
 * commits weren't let go of: the next a base adopts a head for (forks/adopt). Merged ones too: a
 * squash or rebase never brought the head's own commits here, and refs/pull/<n>/head keeps them,
 * as GitHub does. One row of pulls_gone_head, however many pull requests the head had here.
 */
function selectGoneHeadedIn(
  sql: SqlStorage,
  headRepoId: number,
  after: number,
): number | undefined {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM pulls WHERE head_repo_id = ? AND head_gone_at IS NOT NULL " +
        "AND let_go_at IS NULL AND number > ? ORDER BY number LIMIT 1",
      headRepoId,
      after,
    )
    .toArray()[0]?.number;
}

/**
 * The open pulls whose head is one of `refs` in this repository, by head then number: the branches
 * page's pulls, one statement for the page's heads. At most `limit`.
 */
function selectOpenPullsForHeads(
  sql: SqlStorage,
  repoId: number,
  refs: readonly string[],
  limit: number,
): Pulls.Stored[] {
  if (refs.length === 0) return [];
  const numbers = sql
    .exec<{ number: number }>(
      "SELECT p.number FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.head_repo_id = ? AND p.head_ref IN (SELECT value FROM json_each(?)) " +
        "AND i.state = 'open' ORDER BY p.head_ref, p.number LIMIT ?",
      repoId,
      JSON.stringify(refs),
      limit,
    )
    .toArray();
  return numbers.flatMap((r) => {
    const pull = selectPull(sql, repoId, r.number);
    return pull === undefined ? [] : [pull];
  });
}

/**
 * Of `oids`, those that are or were a pull request's head, with the newest such pull's number: each
 * a lookup in pull_revisions_head. A ref log page's commits, so its length bounds them.
 */
function selectProposedAt(
  sql: SqlStorage,
  oids: readonly (Repo.Oid | null)[],
): ReadonlyMap<string | null, number> {
  return new Map(
    sql
      .exec<{ oid: string; number: number }>(
        "SELECT head_oid AS oid, max(number) AS number FROM pull_revisions " +
          "WHERE head_oid IN (SELECT value FROM json_each(?)) GROUP BY head_oid",
        JSON.stringify(oids),
      )
      .toArray()
      .map((r) => [r.oid, r.number] as const),
  );
}

/** A pull that merged as one of the commits asked about (pulls_merged_oid). */
interface MergedAs {
  readonly number: number;
  readonly mergedOid: Repo.Oid;
  readonly headOid: Repo.Oid;
  readonly headRepoId: number | null;
  readonly authorId: Repo.AccountId;
  readonly authorOwnerId: Repo.AccountId | null;
}

/** The pulls that merged as one of `oids`, with their own heads and who opened them. */
function selectMergedAs(
  sql: SqlStorage,
  oids: readonly Repo.Oid[],
): MergedAs[] {
  return sql
    .exec<{
      number: number;
      mergedOid: string;
      headOid: string;
      headRepoId: number | null;
      authorId: number;
      authorOwnerId: number | null;
    }>(
      "SELECT p.number, p.merged_oid AS mergedOid, p.head_oid AS headOid, p.head_repo_id AS headRepoId, " +
        "i.author_id AS authorId, i.author_owner_id AS authorOwnerId " +
        "FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.merged_oid IN (SELECT value FROM json_each(?)) ORDER BY p.number",
      JSON.stringify(oids),
    )
    .toArray();
}

/** The pulls that merged as one of `oids`, the newest `limit`, as a release's notes name them. */
function selectNoted(
  sql: SqlStorage,
  oids: readonly Repo.Oid[],
  limit: number,
): { number: number; title: string; authorId: number }[] {
  return sql
    .exec<{ number: number; title: string; authorId: number }>(
      "SELECT p.number, i.title, i.author_id AS authorId " +
        "FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.merged_oid IN (SELECT value FROM json_each(?)) ORDER BY p.merged_at DESC, p.number DESC LIMIT ?",
      JSON.stringify(oids),
      limit,
    )
    .toArray();
}

/** A merged pull request's opener. */
interface Brought {
  readonly number: number;
  readonly opener: Repo.Actor;
}

type BroughtRow = {
  readonly number: number;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
};

const broughtOf = (r: BroughtRow): Brought => ({
  number: r.number,
  opener: { accountId: r.authorId, ownerId: r.authorOwnerId },
});

const BROUGHT =
  "SELECT p.number, i.author_id AS authorId, i.author_owner_id AS authorOwnerId " +
  "FROM pulls p JOIN issues i ON i.number = p.number ";

/** The pulls merged into `branch` from `since` on, the newest `limit`. */
function selectMergedInto(
  sql: SqlStorage,
  branch: string,
  since: number,
  limit: number,
): Brought[] {
  return sql
    .exec<BroughtRow>(
      BROUGHT +
        "WHERE p.base_ref = ? AND p.merged_at >= ? ORDER BY p.merged_at DESC, p.number DESC LIMIT ?",
      branch,
      since,
      limit,
    )
    .toArray()
    .map(broughtOf);
}

/** The merged pull that had `oid` as a head, the first of them. */
function selectMergedWithHead(
  sql: SqlStorage,
  oid: Repo.Oid,
): Brought | undefined {
  return sql
    .exec<BroughtRow>(
      BROUGHT +
        "WHERE p.merged_at IS NOT NULL AND p.number IN (SELECT number FROM pull_revisions WHERE head_oid = ?) ORDER BY p.number LIMIT 1",
      oid,
    )
    .toArray()
    .map(broughtOf)[0];
}

/**
 * The pulls merged into `branch` whose last head was `oid`, the newest `limit`, each with the commit it merged as: the
 * head itself where the merge kept it, and other commits with the same changes where it was squashed or rebased.
 */
function selectMergedAtHead(
  sql: SqlStorage,
  branch: string,
  oid: Repo.Oid,
  limit: number,
): { readonly number: number; readonly mergedOid: Repo.Oid }[] {
  return sql
    .exec<{ number: number; mergedOid: string }>(
      "SELECT number, merged_oid AS mergedOid FROM pulls INDEXED BY pulls_head_oid WHERE head_oid = ? " +
        "AND base_ref = ? AND merged_oid IS NOT NULL ORDER BY number DESC LIMIT ?",
      oid,
      branch,
      limit,
    )
    .toArray();
}

/** The pulls that had `oid` as a head, merged as it or brought it in: the commit page's pulls, the newest first. */
function selectCommitPulls(
  sql: SqlStorage,
  oid: Repo.Oid,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM pull_revisions WHERE head_oid = ? UNION SELECT number FROM pulls WHERE merged_oid = ? " +
        "UNION SELECT number FROM pull_commits WHERE oid = ? ORDER BY number DESC LIMIT ?",
      oid,
      oid,
      oid,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * The pull request each of `oids` came by, with the act that opened it: one that merged as it, had it as a head or
 * brought it in. Where there are several, one from another repository, then the oldest.
 */
function selectBroughtBy(
  sql: SqlStorage,
  oids: readonly Repo.Oid[],
  repoId: number,
): ReadonlyMap<Repo.Oid, { number: number; headRepoId: number; act: number }> {
  const out = new Map<
    Repo.Oid,
    { number: number; headRepoId: number; act: number }
  >();
  if (oids.length === 0) return out;
  const rows = sql.exec<{
    oid: string;
    number: number;
    headRepoId: number;
    act: number;
  }>(
    "WITH o AS (SELECT value AS oid FROM json_each(?)), n AS (" +
      "SELECT o.oid, r.number FROM o JOIN pull_revisions r ON r.head_oid = o.oid " +
      "UNION SELECT o.oid, m.number FROM o JOIN pulls m ON m.merged_oid = o.oid " +
      "UNION SELECT o.oid, c.number FROM o JOIN pull_commits c ON c.oid = o.oid) " +
      "SELECT n.oid, n.number, p.head_repo_id AS headRepoId, p.act FROM n JOIN pulls p ON p.number = n.number " +
      "ORDER BY n.number",
    JSON.stringify(oids),
  );
  for (const { oid, ...pull } of rows) {
    const held = out.get(oid);
    if (
      held === undefined ||
      (held.headRepoId === repoId && pull.headRepoId !== repoId)
    )
      out.set(oid, pull);
  }
  return out;
}

/** Merged pull `number` brought these commits in (pulls-commits.ts). */
function insertPullCommits(
  sql: SqlStorage,
  number: number,
  oids: readonly Repo.Oid[],
): void {
  sql.exec(
    "INSERT OR IGNORE INTO pull_commits (oid, number) SELECT value, ? FROM json_each(?)",
    number,
    JSON.stringify(oids),
  );
}

/** The newest merged pull whose commits aren't kept yet. */
function selectUnkeptPull(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM pulls WHERE merged_at IS NOT NULL AND commits_kept = 0 ORDER BY number DESC LIMIT 1",
    )
    .toArray()[0]?.number;
}

function markCommitsKept(sql: SqlStorage, number: number): void {
  sql.exec("UPDATE pulls SET commits_kept = 1 WHERE number = ?", number);
}

// ---- revisions ----

/** The base pull `number` had when its head was `head`, the last time it was; null when it never was. */
function selectBaseAt(
  sql: SqlStorage,
  number: number,
  head: string,
): Repo.Oid | null {
  return (
    sql
      .exec<{ base: string }>(
        "SELECT base_oid AS base FROM pull_revisions INDEXED BY pull_revisions_head WHERE head_oid = ? AND number = ? ORDER BY revision DESC LIMIT 1",
        head,
        number,
      )
      .toArray()[0]?.base ?? null
  );
}

/** When pull `number` was opened here: its first revision's time, which for a copied one is the copy's. */
function selectOpenedHereAt(
  sql: SqlStorage,
  number: number,
): Repo.Millis | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT at FROM pull_revisions WHERE number = ? AND revision = 1",
      number,
    )
    .toArray()[0]?.at;
}

/** The revision at which `head` was pull `number`'s head, or null: one indexed read. */
function selectRevisionOf(
  sql: SqlStorage,
  number: number,
  head: string,
): number | null {
  return (
    sql
      .exec<{ revision: number }>(
        "SELECT revision FROM pull_revisions INDEXED BY pull_revisions_head WHERE head_oid = ? AND number = ? ORDER BY revision DESC LIMIT 1",
        head,
        number,
      )
      .toArray()[0]?.revision ?? null
  );
}

function insertRevision(
  sql: SqlStorage,
  number: number,
  revision: number,
  head: Repo.Oid,
  base: Repo.Oid,
  /** The act that brought the head. */
  act: Acts.Def,
  at: Repo.Millis,
): void {
  const by = Acts.actorOf(act);
  sql
    .exec(
      "INSERT INTO pull_revisions (number, revision, head_oid, base_oid, by_id, by_owner_id, act, at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
      number,
      revision,
      head,
      base,
      by?.accountId ?? null,
      by?.ownerId ?? null,
      ActsSql.put(sql, act),
      at,
    )
    .toArray();
}

/** The act that brought `head` to pull `number`, the last time it did; undefined: it never was there. */
function selectHeadAct(
  sql: SqlStorage,
  number: number,
  head: string,
): Acts.Val | undefined {
  const row = sql
    .exec<{ act: number }>(
      "SELECT act FROM pull_revisions INDEXED BY pull_revisions_head WHERE head_oid = ? AND number = ? ORDER BY revision DESC LIMIT 1",
      head,
      number,
    )
    .toArray()[0];
  return row === undefined ? undefined : ActsSql.select(sql, row.act);
}

/**
 * When pull `number` first had `head`, or undefined when that was never recorded. The first time, since a head
 * pushed away and back is a newer revision of a commit people may have been reading all along.
 */
function selectHeadFirstAt(
  sql: SqlStorage,
  number: number,
  head: Repo.Oid,
): Repo.Millis | undefined {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT MIN(at) AS at FROM pull_revisions INDEXED BY pull_revisions_head WHERE head_oid = ? AND number = ?",
        head,
        number,
      )
      .one().at ?? undefined
  );
}

/** Pull `number`'s head at `at`, or undefined when none was recorded by then. */
function selectHeadAt(
  sql: SqlStorage,
  number: number,
  at: Repo.Millis,
): Repo.Oid | undefined {
  return sql
    .exec<{ head: string }>(
      "SELECT head_oid AS head FROM pull_revisions WHERE number = ? AND at <= ? ORDER BY revision DESC LIMIT 1",
      number,
      at,
    )
    .toArray()[0]?.head;
}

/** When the author last pushed (a revision after the first), at or before `before`; 0 if never. */
function selectLastPushAt(
  sql: SqlStorage,
  number: number,
  before: number,
): number {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(at) AS at FROM pull_revisions WHERE number = ? AND revision > 1 AND at <= ?",
        number,
        before,
      )
      .one().at ?? 0
  );
}

/** When a review still asked for was last requested; 0 if none is. */
function selectLastRequestAt(sql: SqlStorage, number: number): number {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(at) AS at FROM pull_reviewers WHERE number = ?",
        number,
      )
      .one().at ?? 0
  );
}

/** Who asked for a review still asked for, at `since` or later: once for each they asked for. */
function selectAskersSince(
  sql: SqlStorage,
  number: number,
  since: number,
): Repo.AccountId[] {
  return sql
    .exec<{ by: number }>(
      "SELECT requested_by AS by FROM pull_reviewers " +
        "WHERE number = ? AND at >= ? AND requested_by IS NOT NULL LIMIT ?",
      number,
      since,
      Pulls.MAX_REQUESTED,
    )
    .toArray()
    .map((r) => r.by);
}

/** When this account's review was requested; undefined if it isn't. */
function selectRequestedAt(
  sql: SqlStorage,
  number: number,
  accountId: number,
): number | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT at FROM pull_reviewers WHERE number = ? AND kind = 'account' AND reviewer_id = ?",
      number,
      accountId,
    )
    .toArray()[0]?.at;
}

// ---- requested reviewers ----

interface Reviewers {
  readonly accounts: Repo.AccountId[];
  readonly teams: number[];
}

function selectReviewers(sql: SqlStorage, number: number): Reviewers {
  const accounts: number[] = [];
  const teams: number[] = [];
  for (const row of sql
    .exec<{ kind: string; reviewerId: number }>(
      "SELECT kind, reviewer_id AS reviewerId FROM pull_reviewers WHERE number = ? ORDER BY kind, reviewer_id LIMIT ?",
      number,
      Pulls.MAX_REQUESTED,
    )
    .toArray())
    (row.kind === "team" ? teams : accounts).push(row.reviewerId);
  return { accounts, teams };
}

/** Open pull requests that ask `reviewerId` (an account) for a review, by number, at most `limit`. */
function selectOpenRequestsOf(
  sql: SqlStorage,
  reviewerId: number,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT r.number FROM pull_reviewers r JOIN issues i ON i.number = r.number " +
        "WHERE r.kind = 'account' AND r.reviewer_id = ? AND i.state = 'open' ORDER BY r.number LIMIT ?",
      reviewerId,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * The review requests `authorId` made on its own open pull requests, at most `limit`, by number: what a retired
 * agent asked of others, which nobody is asking any more (agent-work's handBack). One somebody else made there is
 * still theirs.
 */
function selectOpenRequestsOn(
  sql: SqlStorage,
  authorId: number,
  limit: number,
): { readonly number: number; readonly reviewerId: number }[] {
  return sql
    .exec<{ number: number; reviewerId: number }>(
      "SELECT r.number, r.reviewer_id AS reviewerId FROM pull_reviewers r JOIN issues i ON i.number = r.number JOIN acts a ON a.id = r.act " +
        "WHERE r.kind = 'account' AND i.author_id = ? AND i.state = 'open' AND a.account_id = ? " +
        "ORDER BY r.number, r.reviewer_id LIMIT ?",
      authorId,
      authorId,
      limit,
    )
    .toArray();
}

/** Pull `number`'s requested reviewers that are accounts, with the act that asked each. */
function selectRequested(
  sql: SqlStorage,
  number: number,
): {
  readonly accountId: Repo.AccountId;
  readonly act: Acts.Id;
}[] {
  return sql
    .exec<{ accountId: number; act: number }>(
      "SELECT reviewer_id AS accountId, act FROM pull_reviewers WHERE number = ? AND kind = 'account' ORDER BY reviewer_id LIMIT ?",
      number,
      Pulls.MAX_REQUESTED,
    )
    .toArray();
}

/** How many reviewers and teams pull `number` has requested: a range of the primary key. */
function countReviewers(sql: SqlStorage, number: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM pull_reviewers WHERE number = ?",
      number,
    )
    .one().n;
}

/**
 * Request a review, keeping the act that asked: a hook's start: {reviewer} starts only an agent a
 * writer asked.
 */
function insertReviewer(
  sql: SqlStorage,
  number: number,
  kind: "account" | "team",
  reviewerId: number,
  act: Acts.Def,
  at: Repo.Millis,
): boolean {
  return (
    sql
      .exec(
        "INSERT OR IGNORE INTO pull_reviewers (number, kind, reviewer_id, requested_by, act, at) VALUES (?, ?, ?, ?, ?, ?) RETURNING number",
        number,
        kind,
        reviewerId,
        act.accountId,
        ActsSql.put(sql, act),
        at,
      )
      .toArray().length > 0
  );
}

function deleteReviewer(
  sql: SqlStorage,
  number: number,
  kind: "account" | "team",
  reviewerId: number,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM pull_reviewers WHERE number = ? AND kind = ? AND reviewer_id = ? RETURNING number",
        number,
        kind,
        reviewerId,
      )
      .toArray().length > 0
  );
}

// ---- reviews ----

type ReviewInsert = {
  readonly reviewId: number;
  readonly number: number;
  readonly author: Repo.Actor;
  readonly authorRelation: Issues.AuthorRelation;
  readonly state: "COMMENTED" | "APPROVED" | "CHANGES_REQUESTED";
  readonly body: string;
  readonly revision: number;
  readonly commitOid: Repo.Oid;
  readonly teams: readonly number[];
  /** The act that gives it: whose side it's on, and what its giver could do. */
  readonly act: Acts.Def;
  readonly at: Repo.Millis;
  /** As judged (IssuesReach.storedReach). */
  readonly reach: string | null;
};

function insertReview(sql: SqlStorage, review: ReviewInsert): void {
  sql
    .exec(
      "INSERT INTO reviews (review_id, number, author_id, author_owner_id, author_via, author_via_app, author_relation, state, body, " +
        "revision, commit_oid, teams, act, submitted_at, updated_at, reach) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING review_id",
      review.reviewId,
      review.number,
      review.author.accountId,
      review.author.ownerId,
      review.author.via ?? null,
      review.author.viaApp ?? null,
      review.authorRelation,
      review.state,
      review.body,
      review.revision,
      review.commitOid,
      JSON.stringify(review.teams),
      ActsSql.put(sql, review.act),
      review.at,
      review.at,
      review.reach,
    )
    .toArray();
  keepVerdict(
    sql,
    review.number,
    review.author.accountId,
    review.reviewId,
    review.state,
  );
}

/**
 * The reviewer's standing review on pull `number`, with review `reviewId` (`state`) taken: an
 * approval or change request always; a comment only over another comment, so a later remark doesn't
 * hide a verdict. Reviews taken in the order they were made leave each reviewer's as it stands.
 */
function keepVerdict(
  sql: SqlStorage,
  number: number,
  authorId: number,
  reviewId: number,
  state: string,
): void {
  sql
    .exec(
      "INSERT INTO review_verdicts (number, author_id, review_id) VALUES (?, ?, ?) " +
        "ON CONFLICT (number, author_id) DO UPDATE SET review_id = excluded.review_id " +
        "WHERE ? <> 'COMMENTED' OR (SELECT state FROM reviews WHERE review_id = review_verdicts.review_id) = 'COMMENTED' " +
        "RETURNING review_id",
      number,
      authorId,
      reviewId,
      state,
    )
    .toArray();
}

/** When `authorId` asked for changes on each of `numbers`, where that's their standing review there. */
function selectChangesAsked(
  sql: SqlStorage,
  numbers: readonly number[],
  authorId: number,
): { readonly number: number; readonly at: number }[] {
  return sql
    .exec<{ number: number; at: number }>(
      "SELECT v.number, r.submitted_at AS at FROM json_each(?) AS n " +
        "JOIN review_verdicts AS v ON v.number = n.value AND v.author_id = ? " +
        "JOIN reviews AS r ON r.review_id = v.review_id WHERE r.state = 'CHANGES_REQUESTED'",
      JSON.stringify(numbers),
      authorId,
    )
    .toArray();
}

/**
 * Each reviewer's standing review on pull `number` (review_verdicts), the most recent first, at
 * most `limit`, and how many reviewers have one.
 */
function selectReviewerVerdicts(
  sql: SqlStorage,
  repoId: number,
  number: number,
  limit: number,
): { readonly items: readonly Pulls.Verdict[]; readonly total: number } {
  const rows = sql
    .exec<ReviewRow & { ended: string | null }>(
      "SELECT " +
        "r.review_id AS reviewId, r.number, r.author_id AS authorId, r.author_owner_id AS authorOwnerId, " +
        "r.author_via AS authorVia, r.author_via_app AS authorViaApp, r.author_outside AS authorOutside, r.author_relation AS authorRelation, r.state, r.body, r.revision, r.commit_oid AS commitOid, r.teams, " +
        "r.submitted_at AS submittedAt, r.version, r.reach, r.act, " +
        `CASE WHEN r.state = 'DISMISSED' THEN (SELECT json_object('was', json_extract(prior, '$.state'), 'by', reason) FROM ${VERSIONS_TABLE} ` +
        "WHERE thing_id = 'review/' || r.review_id AND reason IN ('base', 'stale', 'dismiss') ORDER BY version DESC LIMIT 1) END AS ended" +
        " FROM review_verdicts v JOIN reviews r ON r.review_id = v.review_id " +
        "WHERE v.number = ? ORDER BY v.review_id DESC LIMIT ?",
      number,
      limit,
    )
    .toArray();
  const total = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM review_verdicts WHERE number = ?",
      number,
    )
    .one().n;
  return {
    items: rows.map((row) => ({
      ...fromReviewRow(repoId, row),
      ...(row.ended === null
        ? {}
        : { ended: JSON.parse(row.ended) as Pulls.Verdict["ended"] }),
    })),
    total,
  };
}

function selectReviewRow(
  sql: SqlStorage,
  number: number,
  reviewId: number,
): ReviewRow | undefined {
  return sql
    .exec<ReviewRow>(
      "SELECT " +
        REVIEW_COLUMNS +
        " FROM reviews WHERE number = ? AND review_id = ?",
      number,
      reviewId,
    )
    .toArray()[0];
}

/** Whether pull `number` is a draft; undefined when there's no such pull. */
function selectDraft(sql: SqlStorage, number: number): boolean | undefined {
  const row = sql
    .exec<{ draft: number }>("SELECT draft FROM pulls WHERE number = ?", number)
    .toArray()[0];
  return row === undefined ? undefined : row.draft !== 0;
}

/** One review, read by id: a timeline's `reviewed` event names it. */
function selectReview(
  sql: SqlStorage,
  repoId: number,
  number: number,
  reviewId: number,
): Pulls.ReviewVal | undefined {
  const row = selectReviewRow(sql, number, reviewId);
  return row === undefined ? undefined : fromReviewRow(repoId, row);
}

/** How a page walks its ids: which are past its cursor, and the way it sorts them. */
const ORDERED: Readonly<
  Record<Pulls.PageOrder, { readonly past: string; readonly by: string }>
> = {
  asc: { past: ">", by: "ASC" },
  desc: { past: "<", by: "DESC" },
};

/** The id a page starts past; 0, a first page's, is every id newest first too. */
const pastOf = (order: Pulls.PageOrder, after: number): number =>
  order === "desc" && after === 0 ? Number.MAX_SAFE_INTEGER : after;

/** One page of a pull's submitted reviews, oldest first, after review `after`. */
function selectReviews(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: number,
  limit: number,
  order: Pulls.PageOrder = "asc",
  skip = 0,
  /** Only those in these states; every one when undefined. */
  states?: readonly Pulls.SubmittedState[],
): Repo.Page<Pulls.ReviewVal> {
  const rows = sql
    .exec<ReviewRow>(
      "SELECT " +
        REVIEW_COLUMNS +
        " FROM reviews WHERE number = ? AND review_id " +
        ORDERED[order].past +
        " ? " +
        (states === undefined
          ? ""
          : "AND state IN (" + states.map(() => "?").join(", ") + ") ") +
        "ORDER BY review_id " +
        ORDERED[order].by +
        " LIMIT ? OFFSET ?",
      number,
      pastOf(order, after),
      ...(states ?? []),
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => fromReviewRow(repoId, row)),
    next:
      rows.length > limit ? String(page[page.length - 1]?.reviewId ?? 0) : null,
  };
}

/**
 * A verdict (review `r`, given by act `a`) counts only if its giver had write access when they gave
 * it. A reader's is kept and shown, and decides nothing, and so is one whose act holds no role. The gate
 * asks besides whether its giver can write still (merge-reviewers.ts).
 * Asked of each reviewer's latest verdict, never to choose it: otherwise someone who approved as a
 * writer, then asked for changes as a reader, would go back to approving.
 */
const COUNTS = `(coalesce(a.role, '') IN (${ROLES.filter(
  (role) => rank(role) >= rank("write"),
)
  .map((role) => "'" + role + "'")
  .join(", ")}))`;

/** Each reviewer's latest approval or change request given at `revision`, of those that count (COUNTS). */
function selectStanding(
  sql: SqlStorage,
  number: number,
  revision: number,
): {
  readonly reviewId: number;
  readonly authorId: number;
  readonly state: string;
  readonly teams: readonly number[];
}[] {
  return sql
    .exec<{ reviewId: number; authorId: number; state: string; teams: string }>(
      "SELECT r.review_id AS reviewId, r.author_id AS authorId, r.state, r.teams " +
        "FROM reviews r JOIN acts a ON a.id = r.act JOIN (SELECT MAX(review_id) AS id FROM reviews " +
        "WHERE number = ? AND revision = ? AND state IN ('APPROVED', 'CHANGES_REQUESTED') GROUP BY author_id) v " +
        `ON r.review_id = v.id WHERE ${COUNTS} ORDER BY r.review_id`,
      number,
      revision,
    )
    .toArray()
    .map((r) => ({ ...r, teams: numbersIn(r.teams) }));
}

/**
 * Each reviewer's latest verdict, the most recently changed first (a dismissal changes it), at
 * most `limit`: what the Tenant's review list keeps by reviewer, with the revision it was given at.
 * Whether or not it counts: the list shows each reader only their own.
 */
function selectLatestVerdicts(
  sql: SqlStorage,
  number: number,
  limit: number,
): {
  readonly authorId: number;
  readonly state: string;
  readonly revision: number;
}[] {
  return sql
    .exec<{ authorId: number; state: string; revision: number }>(
      "SELECT r.author_id AS authorId, r.state, r.revision " +
        "FROM reviews r JOIN (SELECT MAX(review_id) AS id FROM reviews " +
        "WHERE number = ? AND state IN ('APPROVED', 'CHANGES_REQUESTED', 'DISMISSED') AND author_outside IS NULL GROUP BY author_id) v " +
        "ON r.review_id = v.id ORDER BY r.updated_at DESC, r.review_id DESC LIMIT ?",
      number,
      limit,
    )
    .toArray();
}

/**
 * Who has left a COMMENTED review, the latest to first, at most `limit`: GitHub's Reviewers field
 * counts them beside who was asked and who gave a verdict (project-items-ops.ts reviewersOf).
 */
function selectCommenters(
  sql: SqlStorage,
  number: number,
  limit: number,
): number[] {
  return sql
    .exec<{ authorId: number }>(
      "SELECT author_id AS authorId FROM reviews WHERE number = ? AND state = 'COMMENTED' AND author_outside IS NULL " +
        "GROUP BY author_id ORDER BY MAX(review_id) DESC LIMIT ?",
      number,
      limit,
    )
    .toArray()
    .map((r) => r.authorId);
}

/** The reviews selectAnswerable looks through: the newest. */
const ANSWERABLE_READ = 100;

/**
 * Whose review the author's answer hands back to them: each reviewer but `author` who hasn't given a
 * verdict, or whose newest asks for changes. An approval, or a verdict dismissed, asks nothing more.
 */
function selectAnswerable(
  sql: SqlStorage,
  number: number,
  author: number,
): number[] {
  const newest = new Map<number, string>();
  for (const { authorId, state } of sql.exec<{
    authorId: number;
    state: string;
  }>(
    "SELECT author_id AS authorId, state FROM reviews WHERE number = ? AND author_outside IS NULL ORDER BY review_id DESC LIMIT ?",
    number,
    ANSWERABLE_READ,
  )) {
    const held = newest.get(authorId);
    if (held === undefined || held === "COMMENTED") newest.set(authorId, state);
  }
  return [...newest]
    .filter(
      ([id, state]) =>
        id !== author &&
        (state === "COMMENTED" || state === "CHANGES_REQUESTED"),
    )
    .map(([id]) => id);
}

/** A pull's current revision; 0 when there's no such pull. */
function selectRevision(sql: SqlStorage, number: number): number {
  return (
    sql
      .exec<{ revision: number }>(
        "SELECT revision FROM pulls WHERE number = ?",
        number,
      )
      .toArray()[0]?.revision ?? 0
  );
}

/**
 * The most reviewers' verdicts the gate weighs; selectVerdicts answers one more to say "past it". As many
 * more may give one that doesn't count, so readers never take a writer's place.
 */
const MAX_VERDICTS = 1000;

/**
 * Whether `authorId`'s verdict on pull `number` would be one reviewer too many: they have none of its kind
 * there yet, and MAX_VERDICTS others have one. `counts`: whether theirs would count (COUNTS).
 */
function verdictsFull(
  sql: SqlStorage,
  number: number,
  authorId: number,
  counts: boolean,
): boolean {
  const row = sql
    .exec<{ n: number; mine: number }>(
      "SELECT count(DISTINCT r.author_id) AS n, count(CASE WHEN r.author_id = ? THEN 1 END) AS mine " +
        "FROM reviews r JOIN acts a ON a.id = r.act " +
        `WHERE r.number = ? AND r.state IN ('APPROVED', 'CHANGES_REQUESTED', 'DISMISSED') AND ${counts ? "" : "NOT "}${COUNTS}`,
      authorId,
      number,
    )
    .one();
  return row.mine === 0 && row.n >= MAX_VERDICTS;
}

/**
 * Each reviewer's latest verdict (approve, request changes, or a dismissal of either), at any
 * revision, of those that count (COUNTS): the gate's input. At most one row per reviewer, and reviewers per pull are bounded by
 * submitReview, so this is bounded work.
 */
function selectVerdicts(
  sql: SqlStorage,
  number: number,
): {
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorChain: readonly number[];
  readonly countsAs: Reach.CountsAs | null;
  readonly state: string;
  readonly revision: number;
  readonly teams: readonly number[];
}[] {
  return sql
    .exec<{
      authorId: number;
      authorOwnerId: number | null;
      authorChain: string;
      roleFrom: number | null;
      roleFromLogin: string | null;
      state: string;
      revision: number;
      teams: string;
    }>(
      "SELECT r.author_id AS authorId, r.author_owner_id AS authorOwnerId, a.chain AS authorChain, " +
        "a.role_from AS roleFrom, a.role_from_login AS roleFromLogin, r.state, r.revision, r.teams " +
        "FROM reviews r JOIN acts a ON a.id = r.act JOIN (SELECT MAX(review_id) AS id FROM reviews " +
        "WHERE number = ? AND state IN ('APPROVED', 'CHANGES_REQUESTED', 'DISMISSED') GROUP BY author_id) v " +
        `ON r.review_id = v.id WHERE ${COUNTS} ORDER BY r.author_id LIMIT ?`,
      number,
      MAX_VERDICTS + 1,
    )
    .toArray()
    .map(({ roleFrom, roleFromLogin, ...r }) => ({
      ...r,
      authorChain: numbersIn(r.authorChain),
      countsAs:
        roleFrom === null
          ? null
          : { accountId: roleFrom, login: roleFromLogin ?? "" },
      teams: numbersIn(r.teams),
    }));
}

/** Whose latest verdict approves or asks for changes and doesn't count, for they couldn't write when they gave it (COUNTS). */
function selectNotCounted(sql: SqlStorage, number: number): number[] {
  return sql
    .exec<{ authorId: number }>(
      "SELECT r.author_id AS authorId FROM reviews r JOIN acts a ON a.id = r.act JOIN (SELECT MAX(review_id) AS id FROM reviews " +
        "WHERE number = ? AND state IN ('APPROVED', 'CHANGES_REQUESTED', 'DISMISSED') GROUP BY author_id) v " +
        `ON r.review_id = v.id WHERE r.state <> 'DISMISSED' AND NOT ${COUNTS} ORDER BY r.author_id LIMIT ?`,
      number,
      MAX_VERDICTS,
    )
    .toArray()
    .map((r) => r.authorId);
}

/** Who pushed revision `revision` of pull `number`, if anyone is recorded. */
function selectPusher(
  sql: SqlStorage,
  number: number,
  revision: number,
): {
  readonly accountId: Repo.AccountId | null;
  readonly countsAs: Reach.CountsAs | null;
  readonly runPeople: readonly Repo.AccountId[];
} | null {
  const row = sql
    .exec<{ act: number }>(
      "SELECT act FROM pull_revisions WHERE number = ? AND revision = ?",
      number,
      revision,
    )
    .toArray()[0];
  if (row === undefined) return null;
  const act = ActsSql.select(sql, row.act);
  // A CI job's push is no account's: its run's people stand for it.
  const accountId =
    act.accountId === null || isBuiltinBot(act.accountId)
      ? null
      : act.accountId;
  const runPeople = ActsSql.runPeopleOf(sql, act);
  return accountId === null && runPeople.length === 0
    ? null
    : { accountId, countsAs: act.roleFrom, runPeople };
}

/**
 * How many live comments on lines, in no review, others than `reader` wrote after `since`, among the pull's newest
 * Issues.FRESH_MOST (ids go up with time).
 */
function countFreshLines(
  sql: SqlStorage,
  number: number,
  since: number,
  reader: number,
): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM (" +
        "SELECT review_id, author_id, created_at, deleted_at FROM review_comments WHERE number = ?1 ORDER BY comment_id DESC LIMIT ?4" +
        ") WHERE review_id IS NULL AND deleted_at IS NULL AND created_at > ?2 AND author_id <> ?3",
      number,
      since,
      reader,
      Issues.FRESH_MOST,
    )
    .one().n;
}

/** How many of a pull's threads are unresolved (outdated ones too, as GitHub counts). */
function countUnresolvedThreads(sql: SqlStorage, number: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM review_threads t JOIN review_comments c ON c.comment_id = t.root_id " +
        "WHERE t.number = ? AND t.resolved_at IS NULL AND t.resolved_outside IS NULL AND c.deleted_at IS NULL AND c.author_outside IS NULL",
      number,
    )
    .one().n;
}

/** The approvals at an earlier head than `revision`: what a push dismisses as stale. */
function selectStaleApprovals(
  sql: SqlStorage,
  number: number,
  revision: number,
): ReviewRow[] {
  return sql
    .exec<ReviewRow>(
      "SELECT " +
        REVIEW_COLUMNS +
        " FROM reviews WHERE number = ? AND revision < ? AND state = 'APPROVED' AND author_outside IS NULL",
      number,
      revision,
    )
    .toArray();
}

/** Whether githost itself ever dismissed review `reviewId` (a push or a new base; no actor). */
function wasDismissedByGithost(sql: SqlStorage, reviewId: number): boolean {
  return (
    sql
      .exec(
        `SELECT version FROM ${VERSIONS_TABLE} WHERE thing_id = ? AND actor IS NULL LIMIT 1`,
        "review/" + String(reviewId),
      )
      .toArray().length > 0
  );
}

/** Whether pull `number` took another base at or after `since`. */
function baseChangedSince(
  sql: SqlStorage,
  number: number,
  since: Repo.Millis,
): boolean {
  return (
    sql
      .exec(
        `SELECT version FROM ${VERSIONS_TABLE} WHERE thing_id = ? AND at >= ? LIMIT 1`,
        "pull/" + String(number) + "/base",
        since,
      )
      .toArray().length > 0
  );
}

/** Pull `number`'s last change of base, if it was at or after `since`: when, and the branch it left. */
function selectBaseLeft(
  sql: SqlStorage,
  number: number,
  since: Repo.Millis,
): { readonly at: Repo.Millis; readonly ref: string } | undefined {
  const row = sql
    .exec<{ at: number; prior: string }>(
      `SELECT at, prior FROM ${VERSIONS_TABLE} WHERE thing_id = ? ORDER BY version DESC LIMIT 1`,
      "pull/" + String(number) + "/base",
    )
    .toArray()[0];
  if (row === undefined || row.at < since) return undefined;
  const { ref } = JSON.parse(row.prior) as { readonly ref: string };
  return { at: row.at, ref };
}

/** Pull `number`'s base at `at`, if it has had another since: the branch it was, and its latest change, when and whose. */
function selectBaseSince(
  sql: SqlStorage,
  number: number,
  at: Repo.Millis,
):
  | {
      readonly ref: string;
      readonly at: Repo.Millis;
      readonly by: Repo.AccountId | null;
    }
  | undefined {
  const thing = "pull/" + String(number) + "/base";
  const row = sql
    .exec<{ prior: string; at: number; by: number | null }>(
      `SELECT v.prior, l.at, l.actor AS "by" FROM ` +
        `(SELECT prior FROM ${VERSIONS_TABLE} WHERE thing_id = ?1 AND at >= ?2 ORDER BY version LIMIT 1) v, ` +
        `(SELECT at, actor FROM ${VERSIONS_TABLE} WHERE thing_id = ?1 ORDER BY version DESC LIMIT 1) l`,
      thing,
      at,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const { ref } = JSON.parse(row.prior) as { readonly ref: string };
  return { ref, at: row.at, by: row.by };
}

/** `accountId`'s latest review of pull `number` that named its commit: which one, of what, and when. */
function selectLastRead(
  sql: SqlStorage,
  number: number,
  accountId: Repo.AccountId,
):
  | {
      readonly reviewId: number;
      readonly commit: Repo.Oid;
      readonly at: Repo.Millis;
    }
  | undefined {
  return sql
    .exec<{ reviewId: number; commit: string; at: number }>(
      'SELECT review_id AS reviewId, commit_oid AS "commit", submitted_at AS at FROM reviews ' +
        "WHERE number = ? AND author_id = ? AND author_outside IS NULL AND commit_oid IS NOT NULL ORDER BY review_id DESC LIMIT 1",
      number,
      accountId,
    )
    .toArray()[0];
}

/** When `accountId` was last told that pull `number`'s base had changed (pulls-base-read.ts). */
function selectBaseTold(
  sql: SqlStorage,
  number: number,
  accountId: Repo.AccountId,
): Repo.Millis | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT at FROM pull_base_told WHERE number = ? AND account_id = ?",
      number,
      accountId,
    )
    .toArray()[0]?.at;
}

function putBaseTold(
  sql: SqlStorage,
  number: number,
  accountId: Repo.AccountId,
  at: Repo.Millis,
): void {
  sql.exec(
    "INSERT INTO pull_base_told (number, account_id, at) VALUES (?, ?, ?) ON CONFLICT (number, account_id) DO UPDATE SET at = excluded.at",
    number,
    accountId,
    at,
  );
}

/** `relation`: how its author stands, when they're the one rewriting it; else it stays as it was. */
function updateReview(
  sql: SqlStorage,
  reviewId: number,
  state: string,
  body: string,
  relation: Issues.AuthorRelation | undefined,
  now: Repo.Millis,
): void {
  sql
    .exec(
      "UPDATE reviews SET state = ?, body = ?, author_relation = COALESCE(?, author_relation), updated_at = ?, version = version + 1 WHERE review_id = ? RETURNING review_id",
      state,
      body,
      relation ?? null,
      now,
      reviewId,
    )
    .toArray();
}

/** One review or live review comment on a pull: who, and when. */
interface Spoke {
  readonly authorId: Repo.AccountId;
  readonly at: number;
  /** A review that approves, and stands. */
  readonly approved: boolean;
  /** A review that was dismissed: it asks nothing of the author. */
  readonly dismissed: boolean;
}

/**
 * Every review and live review comment on a pull, who and when, in one read. Turn-taking
 * (PullsOps.waitingOn, PullsOps.turnAt) asks several questions of these (who spoke last other than
 * the author, the author's latest before that, who spoke in a round) and answers them all from this
 * one list, so an act reads the pull's conversation once, not once a question. It grows with the
 * conversation, a row a comment: nothing caps a pull's comments (#220).
 */
function selectSpoken(sql: SqlStorage, number: number): Spoke[] {
  return sql
    .exec<{
      authorId: number;
      at: number;
      approved: number;
      dismissed: number;
    }>(
      "SELECT author_id AS authorId, created_at AS at, 0 AS approved, 0 AS dismissed FROM review_comments " +
        "WHERE number = ? AND deleted_at IS NULL AND author_outside IS NULL " +
        "UNION ALL SELECT author_id, submitted_at, state = 'APPROVED', state = 'DISMISSED' FROM reviews WHERE number = ? AND author_outside IS NULL",
      number,
      number,
    )
    .toArray()
    .map((s) => ({
      ...s,
      approved: s.approved !== 0,
      dismissed: s.dismissed !== 0,
    }));
}

// ---- review comments and threads ----

type ReviewCommentInsert = {
  readonly commentId: number;
  readonly number: number;
  readonly reviewId: number | null;
  readonly author: Repo.Actor;
  readonly authorRelation: Issues.AuthorRelation;
  /** Who wrote it, as they stood: it names the session an agent wrote it in. */
  readonly act: Acts.Def;
  readonly body: string;
  readonly path: string;
  /** null for a comment on a whole file. */
  readonly line: number | null;
  readonly side: Pulls.DiffSide;
  readonly startLine: number | null;
  readonly startSide: Pulls.DiffSide | null;
  readonly commitOid: Repo.Oid;
  /** The pull's base at `commitOid`: kept for a line on the old side, which is on its text. */
  readonly baseOid: Repo.Oid;
  readonly diffHunk: string;
  readonly inReplyTo: number | null;
  /** The comment a reply answers: it's where that one is, outdated or not, and was written on its lines. */
  readonly under: ReviewCommentRow | null;
  readonly at: Repo.Millis;
  /** As judged (IssuesReach.storedReach). */
  readonly reach: string | null;
};

function insertReviewComment(sql: SqlStorage, c: ReviewCommentInsert): void {
  const place = c.under ?? {
    line: storedLine(c.line),
    startLine: c.startLine,
    commitOid: c.commitOid,
    originalCommitOid: c.commitOid,
    originalLine: storedLine(c.line),
    originalStartLine: c.startLine,
  };
  sql
    .exec(
      "INSERT INTO review_comments (comment_id, number, review_id, author_id, author_owner_id, author_via, author_via_app, " +
        "author_relation, act, body, path, line, side, start_line, start_side, commit_oid, original_commit_oid, original_line, " +
        "original_start_line, original_base_oid, diff_hunk, in_reply_to, root_id, created_at, reach) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " +
        // A reply joins its parent's thread (the parent's root, or the parent itself); a root is its own.
        "COALESCE((SELECT COALESCE(root_id, comment_id) FROM review_comments WHERE comment_id = ?), ?), ?, ?) " +
        "RETURNING comment_id",
      c.commentId,
      c.number,
      c.reviewId,
      c.author.accountId,
      c.author.ownerId,
      c.author.via ?? null,
      c.author.viaApp ?? null,
      c.authorRelation,
      ActsSql.put(sql, c.act),
      c.body,
      c.path,
      place.line,
      c.side,
      place.startLine,
      c.startSide,
      place.commitOid,
      place.originalCommitOid,
      place.originalLine,
      place.originalStartLine,
      c.side === "LEFT" || c.startSide === "LEFT" ? c.baseOid : null,
      c.diffHunk,
      c.inReplyTo,
      c.inReplyTo,
      c.commentId,
      c.at,
      c.reach,
    )
    .toArray();
  if (c.inReplyTo === null)
    sql
      .exec(
        "INSERT INTO review_threads (root_id, number, live_count) VALUES (?, ?, 1) RETURNING root_id",
        c.commentId,
        c.number,
      )
      .toArray();
  else threadCounts(sql, c.commentId, 1);
}

/** Its thread's live count moves by `by`, for comment `commentId` (its root, or a reply in it). */
function threadCounts(sql: SqlStorage, commentId: number, by: number): void {
  sql
    .exec(
      "UPDATE review_threads SET live_count = MAX(live_count + ?, 0) WHERE root_id = " +
        "(SELECT COALESCE(root_id, comment_id) FROM review_comments WHERE comment_id = ?) RETURNING root_id",
      by,
      commentId,
    )
    .toArray();
}

/** A review comment's row, live or tombstoned. */
function selectReviewCommentRow(
  sql: SqlStorage,
  commentId: number,
): ReviewCommentRow | undefined {
  return sql
    .exec<ReviewCommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM review_comments WHERE comment_id = ?",
      commentId,
    )
    .toArray()[0];
}

function selectReviewComment(
  sql: SqlStorage,
  repoId: number,
  commentId: number,
): Pulls.ReviewCommentVal | undefined {
  const row = selectReviewCommentRow(sql, commentId);
  return row === undefined || row.deletedAt !== null
    ? undefined
    : fromCommentRow(sql, repoId, row);
}

/** A review comment, live or deleted and still kept: a webhook for its deletion says what it was. */
function selectKeptReviewComment(
  sql: SqlStorage,
  repoId: number,
  commentId: number,
): Pulls.ReviewCommentVal | undefined {
  const row = selectReviewCommentRow(sql, commentId);
  return row === undefined ? undefined : fromCommentRow(sql, repoId, row);
}

/** One page of a pull's live review comments, in `order`, after the comment at `after`. */
function selectReviewComments(
  sql: SqlStorage,
  repoId: number,
  number: number,
  order: CommentOrder.CommentOrder,
  after: CommentOrder.CommentPlace | null,
  limit: number,
  skip = 0,
  /** Only those changed at or after it. */
  since = 0,
): Repo.Page<Pulls.ReviewCommentVal> {
  return selectCommentPage(
    sql,
    repoId,
    "number = ?",
    [number],
    order,
    after,
    limit,
    skip,
    since,
  );
}

/**
 * One page of live review comments by `where` (a pull, its review, or the whole repository), in
 * `order`, after the comment at `after`.
 */
function selectCommentPage(
  sql: SqlStorage,
  repoId: number,
  where: string,
  bindings: readonly number[],
  order: CommentOrder.CommentOrder,
  after: CommentOrder.CommentPlace | null,
  limit: number,
  skip: number,
  /** Only those changed at or after it. */
  since: number,
  /** CommentOrder.shorterByChange, for a list of the whole repository. */
  byChange = false,
): Repo.Page<Pulls.ReviewCommentVal> {
  const asked = CommentOrder.commentPage(order, after, since, byChange);
  const rows = sql
    .exec<ReviewCommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM review_comments WHERE " +
        where +
        " AND deleted_at IS NULL AND " +
        asked.where +
        " ORDER BY " +
        asked.order +
        " LIMIT ? OFFSET ?",
      ...bindings,
      ...asked.args,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map((row) => fromCommentRow(sql, repoId, row)),
    next:
      rows.length > limit && last !== undefined
        ? CommentOrder.cursorAfter(order, last)
        : null,
  };
}

/** One page of a submitted review's live line comments, oldest first. */
function selectReviewCommentsOf(
  sql: SqlStorage,
  repoId: number,
  number: number,
  reviewId: number,
  after: number,
  limit: number,
  skip = 0,
): Repo.Page<Pulls.ReviewCommentVal> {
  return selectCommentPage(
    sql,
    repoId,
    "review_id = ? AND number = ?",
    [reviewId, number],
    CommentOrder.OLDEST_FIRST,
    after === 0 ? null : { at: 0, commentId: after },
    limit,
    skip,
    0,
  );
}

/** One page of the repository's live review comments, every pull's, in `order`. */
function selectRepoReviewComments(
  sql: SqlStorage,
  repoId: number,
  order: CommentOrder.CommentOrder,
  after: CommentOrder.CommentPlace | null,
  limit: number,
  skip = 0,
  /** Only those changed at or after it. */
  since = 0,
): Repo.Page<Pulls.ReviewCommentVal> {
  return selectCommentPage(
    sql,
    repoId,
    "TRUE",
    [],
    order,
    after,
    limit,
    skip,
    since,
    CommentOrder.shorterByChange(sql, "review_comments", order, after, since),
  );
}

/**
 * `relation`, as updateReview's. With another suggestion than it had (`resuggested`), it's no longer the
 * one a commit applied.
 */
function updateReviewCommentBody(
  sql: SqlStorage,
  commentId: number,
  body: string,
  resuggested: boolean,
  relation: Issues.AuthorRelation | undefined,
  now: Repo.Millis,
): void {
  sql
    .exec(
      "UPDATE review_comments SET body = ?, author_relation = COALESCE(?, author_relation), updated_at = ?, version = version + 1, " +
        "applied_oid = CASE WHEN ? THEN NULL ELSE applied_oid END WHERE comment_id = ? RETURNING comment_id",
      body,
      relation ?? null,
      now,
      resuggested ? 1 : 0,
      commentId,
    )
    .toArray();
}

function markReviewCommentDeleted(
  sql: SqlStorage,
  commentId: number,
  at: Repo.Millis | null,
  by: Repo.AccountId | null,
): void {
  // A delete of a live comment, or a restore of a deleted one, moves its thread's count.
  const was = sql
    .exec<{ deletedAt: number | null }>(
      "SELECT deleted_at AS deletedAt FROM review_comments WHERE comment_id = ?",
      commentId,
    )
    .toArray()[0];
  if (was !== undefined && (was.deletedAt === null) !== (at === null))
    threadCounts(sql, commentId, at === null ? 1 : -1);
  sql
    .exec(
      "UPDATE review_comments SET deleted_at = ?, deleted_by = ?, version = version + 1 WHERE comment_id = ? RETURNING comment_id",
      at,
      by,
      commentId,
    )
    .toArray();
}

/** Where a line comment is at a head: its last line, and its first when it's on more than one. */
type LinePlace = { readonly line: number; readonly startLine: number | null };

/** Where a line comment was first written, and which commit its suggestion went in as (pulls-lines.ts). */
type LineOrigin = LinePlace & {
  readonly commentId: number;
  readonly path: string;
  readonly side: Pulls.DiffSide;
  readonly startSide: Pulls.DiffSide | null;
  readonly commitOid: Repo.Oid;
  /** The base when `commitOid` was the head, for a line on the old side. */
  readonly baseOid: Repo.Oid | null;
  readonly appliedOid: Repo.Oid | null;
  /** Read only for one whose suggestion was applied. */
  readonly body: string | null;
  /** Where it was last, and the commit that was right for; null when it's outdated. */
  readonly lastLine: number | null;
  readonly lastStartLine: number | null;
  readonly lastCommitOid: Repo.Oid;
  /** The base at that commit, for a line on the old side. */
  readonly lastBaseOid: Repo.Oid | null;
};

/** Whether pull `number` has a comment on a line, outdated or not. */
function hasLineComments(sql: SqlStorage, number: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM review_comments WHERE number = ? AND original_line > 0 LIMIT 1",
        number,
      )
      .toArray().length > 0
  );
}

/**
 * Pull `number`'s line comments, newest first: `limit` of those before `which` (null: the newest), or those
 * among the ids `which` lists. A reply is where its thread's first comment was written, not where that one
 * had got to when it was answered.
 */
function selectLineOrigins(
  sql: SqlStorage,
  number: number,
  which: number | null | readonly number[],
  limit: number,
): readonly LineOrigin[] {
  const among = which !== null && typeof which !== "number";
  return sql
    .exec<LineOrigin>(
      "SELECT c.comment_id AS commentId, o.path, o.side, o.start_side AS startSide, " +
        "o.original_commit_oid AS commitOid, o.original_line AS line, o.original_start_line AS startLine, " +
        "o.original_base_oid AS baseOid, c.applied_oid AS appliedOid, " +
        "CASE WHEN c.applied_oid IS NOT NULL THEN c.body END AS body, " +
        "o.line AS lastLine, o.start_line AS lastStartLine, o.commit_oid AS lastCommitOid, " +
        "CASE WHEN o.original_base_oid IS NOT NULL AND o.line IS NOT NULL THEN (SELECT r.base_oid FROM pull_revisions r " +
        "WHERE r.head_oid = o.commit_oid AND r.number = c.number ORDER BY r.revision DESC LIMIT 1) END AS lastBaseOid " +
        "FROM review_comments c JOIN review_comments o ON o.comment_id = " +
        // The first comment may have been purged: its replies then stand for themselves.
        "COALESCE((SELECT t.comment_id FROM review_comments t WHERE t.comment_id = c.root_id), c.comment_id) " +
        "WHERE c.number = ? AND c.original_line > 0 AND " +
        (among
          ? "c.comment_id IN (SELECT value FROM json_each(?)) "
          : "c.comment_id < ? ") +
        "ORDER BY c.comment_id DESC LIMIT ?",
      number,
      among ? JSON.stringify(which) : (which ?? Number.MAX_SAFE_INTEGER),
      limit,
    )
    .toArray();
}

/**
 * Each comment in `places` is where it says at `head`, or outdated (null): it loses its line and keeps
 * the commit it was last right for. One already there isn't written.
 */
function placeLines(
  sql: SqlStorage,
  places: ReadonlyMap<number, LinePlace | null>,
  head: Repo.Oid,
): void {
  sql
    .exec(
      "UPDATE review_comments SET line = j.line, start_line = j.start_line, " +
        "commit_oid = CASE WHEN j.line IS NULL THEN commit_oid ELSE ?1 END " +
        "FROM (SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS line, " +
        "json_extract(value, '$[2]') AS start_line FROM json_each(?2)) AS j " +
        "WHERE review_comments.comment_id = j.id AND (review_comments.line IS NOT j.line " +
        "OR review_comments.start_line IS NOT j.start_line OR (j.line IS NOT NULL AND commit_oid <> ?1)) " +
        "RETURNING comment_id",
      head,
      JSON.stringify(
        [...places].map(([id, p]) => [
          id,
          p?.line ?? null,
          p?.startLine ?? null,
        ]),
      ),
    )
    .toArray();
}

/** Those of comments `ids` whose line isn't known to be right at `head` are outdated. */
function outdateUnplaced(
  sql: SqlStorage,
  ids: readonly number[],
  head: Repo.Oid,
): void {
  sql
    .exec(
      "UPDATE review_comments SET line = NULL, start_line = NULL " +
        "WHERE comment_id IN (SELECT value FROM json_each(?)) AND line > 0 AND commit_oid <> ? RETURNING comment_id",
      JSON.stringify(ids),
      head,
    )
    .toArray();
}

/** Whether pull `number` has a comment on a whole file that's still current. */
function hasFileComments(sql: SqlStorage, number: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM review_comments WHERE number = ? AND line = ? LIMIT 1",
        number,
        WHOLE_FILE,
      )
      .toArray().length > 0
  );
}

/** Comments on whole files that aren't among `paths`, everything pull `number` changes, are outdated. */
function outdateFileComments(
  sql: SqlStorage,
  number: number,
  paths: readonly string[],
): void {
  sql
    .exec(
      "UPDATE review_comments SET line = NULL WHERE number = ? AND line = ? " +
        "AND path NOT IN (SELECT value FROM json_each(?)) RETURNING comment_id",
      number,
      WHOLE_FILE,
      JSON.stringify(paths),
    )
    .toArray();
}

/** The text of pull `number`'s comments among `ids`, those not deleted. */
function selectCommentBodies(
  sql: SqlStorage,
  number: number,
  ids: readonly number[],
): readonly { readonly commentId: number; readonly body: string }[] {
  return sql
    .exec<{ commentId: number; body: string }>(
      "SELECT comment_id AS commentId, body FROM review_comments " +
        "WHERE comment_id IN (SELECT value FROM json_each(?)) AND number = ? AND deleted_at IS NULL",
      JSON.stringify(ids),
      number,
    )
    .toArray();
}

/** Comments `ids`' suggestions went in as `commit`; one that says so already isn't written. */
function setApplied(
  sql: SqlStorage,
  ids: readonly number[],
  commit: Repo.Oid,
): void {
  if (ids.length === 0) return;
  sql
    .exec(
      "UPDATE review_comments SET applied_oid = ? WHERE comment_id IN (SELECT value FROM json_each(?)) " +
        "AND applied_oid IS NOT ? RETURNING comment_id",
      commit,
      JSON.stringify(ids),
      commit,
    )
    .toArray();
}

/** The root of the thread `commentId` is in: one key read. */
function selectThreadRoot(
  sql: SqlStorage,
  commentId: number,
): number | undefined {
  const row = sql
    .exec<{ root: number | null }>(
      "SELECT root_id AS root FROM review_comments WHERE comment_id = ?",
      commentId,
    )
    .toArray()[0];
  return row?.root ?? undefined;
}

type ThreadRow = {
  readonly rootId: number;
  readonly number: number;
  readonly resolvedAt: number | null;
  readonly resolvedById: number | null;
  readonly resolvedByOwnerId: number | null;
  /** Whoever resolved it on GitHub, before it was copied here (issues/outside.ts), which says nothing of when. */
  readonly resolvedOutside: string | null;
  readonly liveCount: number;
};

/** Who resolved a thread and when, where somebody has, here or on GitHub before it came. */
function resolvedOf(t: ThreadRow): Pulls.ThreadResolved | null {
  if (t.resolvedAt !== null && t.resolvedById !== null)
    return {
      at: t.resolvedAt,
      by: actorOf(t.resolvedById, t.resolvedByOwnerId),
    };
  const by = outsiderOf(t.resolvedOutside);
  return by === null ? null : { at: null, by };
}

function selectThreadRow(
  sql: SqlStorage,
  rootId: number,
): ThreadRow | undefined {
  return sql
    .exec<ThreadRow>(
      "SELECT root_id AS rootId, number, resolved_at AS resolvedAt, resolved_by_id AS resolvedById, " +
        "resolved_by_owner_id AS resolvedByOwnerId, resolved_outside AS resolvedOutside, live_count AS liveCount FROM review_threads WHERE root_id = ?",
      rootId,
    )
    .toArray()[0];
}

function updateThread(
  sql: SqlStorage,
  rootId: number,
  resolved: Pulls.ThreadResolved | null,
): void {
  const by = resolved?.by.outside === undefined ? resolved?.by : undefined;
  sql
    .exec(
      "UPDATE review_threads SET resolved_at = ?, resolved_by_id = ?, resolved_by_owner_id = ?, resolved_outside = ? WHERE root_id = ? RETURNING root_id",
      resolved?.at ?? null,
      by?.accountId ?? null,
      by?.ownerId ?? null,
      storedOutside(resolved?.by ?? null),
      rootId,
    )
    .toArray();
}

/**
 * One page of a pull's threads, by root, each with its live comments: at most `perThread`, with
 * `more` when the thread has others. The page also ends early, at a thread boundary, once its
 * bodies pass `maxBytes` (one thread always fits), so a page is bounded whatever the comments
 * hold. A thread whose comments are all deleted is left out.
 */
function selectThreads(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: number,
  limit: number,
  perThread: number,
  maxBytes: number,
  order: Pulls.PageOrder = "asc",
): Repo.Page<Pulls.ReviewThreadVal> {
  const threads = sql
    .exec<ThreadRow>(
      "SELECT root_id AS rootId, number, resolved_at AS resolvedAt, resolved_by_id AS resolvedById, " +
        "resolved_by_owner_id AS resolvedByOwnerId, resolved_outside AS resolvedOutside, live_count AS liveCount FROM review_threads WHERE number = ? AND root_id " +
        ORDERED[order].past +
        " ? ORDER BY root_id " +
        ORDERED[order].by +
        " LIMIT ?",
      number,
      pastOf(order, after),
      limit + 1,
    )
    .toArray();
  const items: Pulls.ReviewThreadVal[] = [];
  let bytes = 0;
  let last: number | null = null;
  let cut = threads.length > limit;
  for (const t of threads.slice(0, limit)) {
    const rows = sql
      .exec<ReviewCommentRow>(
        "SELECT " +
          COMMENT_COLUMNS +
          " FROM review_comments WHERE root_id = ? AND deleted_at IS NULL ORDER BY comment_id LIMIT ?",
        t.rootId,
        perThread + 1,
      )
      .toArray();
    const comments = rows.slice(0, perThread);
    const size = comments.reduce(
      (n, c) => n + c.body.length + c.diffHunk.length,
      0,
    );
    if (items.length > 0 && bytes + size > maxBytes) {
      cut = true;
      break;
    }
    bytes += size;
    last = t.rootId;
    const root = selectReviewCommentRow(sql, t.rootId);
    if (comments.length === 0 || root === undefined) continue;
    items.push({
      threadId: t.rootId,
      pull: t.number,
      path: root.path,
      resolved: resolvedOf(t),
      outdated: root.line === null,
      comments: comments.map((row) => fromCommentRow(sql, repoId, row)),
      more: rows.length > perThread,
      replies: Math.max(t.liveCount - 1, 0),
    });
  }
  return { items, next: cut && last !== null ? String(last) : null };
}

/**
 * Purge review comments tombstoned before `before`, at most `page`, once their reactions are gone, at
 * most `most` of those a step. Whether more are due.
 */
function purgeReviewComments(
  sql: SqlStorage,
  before: Repo.Millis,
  page: number,
  most: number,
): boolean {
  const ids = sql
    .exec<{ commentId: number }>(
      "SELECT comment_id AS commentId FROM review_comments WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?",
      before,
      page + 1,
    )
    .toArray()
    .map((r) => r.commentId);
  const now = ids.slice(0, page);
  if (now.length > 0) {
    if (IssuesSql.purgeReactions(sql, "review-comment", now, most)) return true;
    const list = JSON.stringify(now);
    sql
      .exec(
        "DELETE FROM review_comments WHERE comment_id IN (SELECT value FROM json_each(?)) RETURNING comment_id",
        list,
      )
      .toArray();
  }
  return ids.length > page;
}

// ---- pending reviews (their author's only) ----

function selectPendingReview(
  sql: SqlStorage,
  number: number,
  author: Repo.AccountId,
): PendingReviewRow | undefined {
  return sql
    .exec<PendingReviewRow>(
      "SELECT review_id AS reviewId, number, author_id AS authorId, author_owner_id AS authorOwnerId, body, " +
        "commit_oid AS commitOid, created_at AS createdAt, updated_at AS updatedAt FROM pending_reviews WHERE number = ? AND author_id = ?",
      number,
      author,
    )
    .toArray()[0];
}

function insertPendingReview(
  sql: SqlStorage,
  number: number,
  author: Repo.Actor,
  body: string,
  commitOid: Repo.Oid,
  now: Repo.Millis,
): number {
  const reviewId = nextId(sql, "review");
  sql
    .exec(
      "INSERT INTO pending_reviews (review_id, number, author_id, author_owner_id, body, commit_oid, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING review_id",
      reviewId,
      number,
      author.accountId,
      author.ownerId,
      body,
      commitOid,
      now,
      now,
    )
    .toArray();
  return reviewId;
}

function updatePendingBody(
  sql: SqlStorage,
  reviewId: number,
  body: string,
  now: Repo.Millis,
): void {
  sql
    .exec(
      "UPDATE pending_reviews SET body = ?, updated_at = ? WHERE review_id = ? RETURNING review_id",
      body,
      now,
      reviewId,
    )
    .toArray();
}

function selectPendingComments(
  sql: SqlStorage,
  reviewId: number,
): Pulls.DraftComment[] {
  return sql
    .exec<PendingCommentRow>(
      "SELECT comment_id AS commentId, review_id AS reviewId, body, path, line, side, start_line AS startLine, " +
        "start_side AS startSide, commit_oid AS commitOid, in_reply_to AS inReplyTo, diff_hunk AS diffHunk " +
        "FROM pending_comments WHERE review_id = ? ORDER BY comment_id",
      reviewId,
    )
    .toArray()
    .map((r) => ({
      commentId: r.commentId,
      path: r.path,
      body: r.body,
      line: lineOf(r.line),
      side: side(r.side),
      startLine: r.startLine ?? undefined,
      startSide: sideOrNull(r.startSide) ?? undefined,
      diffHunk: r.diffHunk,
      inReplyTo: r.inReplyTo ?? undefined,
      commitOid: r.commitOid,
    }));
}

/**
 * `author`'s draft comments, by the comment's id or the pending review's, oldest first: as the
 * comments they'll be once submitted, for their author to read by id. Nobody else's is found.
 */
function selectDrafts(
  sql: SqlStorage,
  repoId: number,
  author: Pick<Issues.Acting, "actor" | "relation">,
  by: { readonly commentId: number } | { readonly reviewId: number },
): Pulls.ReviewCommentVal[] {
  const one = "commentId" in by;
  return sql
    .exec<
      PendingCommentRow & {
        readonly number: number;
        readonly createdAt: number;
        readonly updatedAt: number;
      }
    >(
      "SELECT c.comment_id AS commentId, c.review_id AS reviewId, c.body AS body, c.path AS path, c.line AS line, " +
        "c.side AS side, c.start_line AS startLine, c.start_side AS startSide, c.commit_oid AS commitOid, " +
        "c.in_reply_to AS inReplyTo, c.diff_hunk AS diffHunk, c.created_at AS createdAt, " +
        "c.updated_at AS updatedAt, r.number AS number " +
        "FROM pending_comments c JOIN pending_reviews r ON r.review_id = c.review_id WHERE " +
        (one ? "c.comment_id = ?" : "c.review_id = ?") +
        " AND r.author_id = ? ORDER BY c.comment_id",
      one ? by.commentId : by.reviewId,
      author.actor.accountId,
    )
    .toArray()
    .map((r) => ({
      repoId,
      commentId: r.commentId,
      pull: r.number,
      reviewId: r.reviewId,
      author: author.actor,
      authorRelation: author.relation,
      body: r.body,
      path: r.path,
      subject: r.line === WHOLE_FILE ? "file" : "line",
      outdated: false,
      line: lineOf(r.line),
      side: side(r.side),
      startLine: r.startLine,
      startSide: sideOrNull(r.startSide),
      commitOid: r.commitOid,
      originalCommitOid: r.commitOid,
      originalLine: lineOf(r.line),
      originalStartLine: r.startLine,
      diffHunk: r.diffHunk,
      inReplyTo: r.inReplyTo,
      reactions: IssuesSql.noReactions(),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      version: String(r.updatedAt),
      // A draft is in no thread anyone resolved.
      threadResolved: false,
    }));
}

/** The pending comments' ids, in order: kept when submitted. */
function selectPendingCommentIds(sql: SqlStorage, reviewId: number): number[] {
  return sql
    .exec<{ commentId: number }>(
      "SELECT comment_id AS commentId FROM pending_comments WHERE review_id = ? ORDER BY comment_id",
      reviewId,
    )
    .toArray()
    .map((r) => r.commentId);
}

/** Whether `commentId` is a draft in somebody's pending review. */
const isPendingComment = (sql: SqlStorage, commentId: number): boolean =>
  sql
    .exec("SELECT 1 FROM pending_comments WHERE comment_id = ?", commentId)
    .toArray().length > 0;

/** Change a draft comment's body; whether it's in the review. */
function updatePendingComment(
  sql: SqlStorage,
  reviewId: number,
  commentId: number,
  body: string,
  now: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE pending_comments SET body = ?, updated_at = ? WHERE comment_id = ? AND review_id = ? RETURNING comment_id",
        body,
        now,
        commentId,
        reviewId,
      )
      .toArray().length > 0
  );
}

/** Remove a draft comment; whether it was in the review. */
function deletePendingComment(
  sql: SqlStorage,
  reviewId: number,
  commentId: number,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM pending_comments WHERE comment_id = ? AND review_id = ? RETURNING comment_id",
        commentId,
        reviewId,
      )
      .toArray().length > 0
  );
}

/** A draft comment, on the commit it names, or on `commitOid`, its review's. A reply names none of its own. */
function insertPendingComment(
  sql: SqlStorage,
  reviewId: number,
  c: Pulls.ReviewCommentCreate,
  commitOid: Repo.Oid,
  now: Repo.Millis,
): number {
  const commentId = nextId(sql, "review-comment");
  sql
    .exec(
      "INSERT INTO pending_comments (comment_id, review_id, body, path, line, side, start_line, start_side, commit_oid, " +
        "in_reply_to, diff_hunk, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING comment_id",
      commentId,
      reviewId,
      c.body,
      c.path,
      storedLine(c.line),
      c.side ?? "RIGHT",
      c.startLine ?? null,
      c.startSide ?? null,
      c.inReplyTo === undefined ? (c.commitOid ?? commitOid) : commitOid,
      c.inReplyTo ?? null,
      c.diffHunk ?? "",
      now,
      now,
    )
    .toArray();
  return commentId;
}

/** Remove a pending review and its comments (submitted or discarded). */
function deletePendingReview(sql: SqlStorage, reviewId: number): void {
  sql
    .exec(
      "DELETE FROM pending_comments WHERE review_id = ? RETURNING comment_id",
      reviewId,
    )
    .toArray();
  sql
    .exec(
      "DELETE FROM pending_reviews WHERE review_id = ? RETURNING review_id",
      reviewId,
    )
    .toArray();
}

// ---- sessions and forks ----

/**
 * The pull's newest sessions (at most ProvenanceSql.MAX_PULL_SESSIONS, which its writes also keep
 * it to), oldest of them first. Bounded here too, so the read never grows with the pull's history.
 */
function selectSessions(sql: SqlStorage, number: number): Pulls.Session[] {
  return sql
    .exec<{ sessionId: string; agentId: number; attachedAt: number }>(
      "SELECT sessionId, agentId, attachedAt FROM (" +
        "SELECT session_id AS sessionId, agent_id AS agentId, attached_at AS attachedAt FROM pull_sessions " +
        "WHERE number = ? ORDER BY attached_at DESC, session_id DESC LIMIT ?) " +
        "ORDER BY attachedAt, sessionId",
      number,
      ProvenanceSql.MAX_PULL_SESSIONS,
    )
    .toArray();
}

/** The pulls into other repositories that this fork's branch `ref` heads. */
function selectOutgoing(
  sql: SqlStorage,
  ref: string,
  limit: number,
): { readonly baseRepoId: number; readonly number: number }[] {
  return sql
    .exec<{ baseRepoId: number; number: number }>(
      "SELECT base_repo_id AS baseRepoId, number FROM pull_outgoing WHERE ref = ? ORDER BY base_repo_id, number LIMIT ?",
      ref,
      limit,
    )
    .toArray();
}

function insertOutgoing(
  sql: SqlStorage,
  ref: string,
  baseRepoId: number,
  number: number,
): void {
  sql
    .exec(
      "INSERT OR REPLACE INTO pull_outgoing (ref, base_repo_id, number) VALUES (?, ?, ?) RETURNING number",
      ref,
      baseRepoId,
      number,
    )
    .toArray();
}

function deleteOutgoing(
  sql: SqlStorage,
  baseRepoId: number,
  number: number,
): void {
  sql
    .exec(
      "DELETE FROM pull_outgoing WHERE base_repo_id = ? AND number = ? RETURNING number",
      baseRepoId,
      number,
    )
    .toArray();
}

// ---- the retention sweep's mark ----

/** Set the sweep's mark to `due` if it's unset; whether it was (the caller then enqueues pulls/sweep). */
function armSweep(sql: SqlStorage, due: number): boolean {
  return (
    sql
      .exec(
        "UPDATE pulls_sweep SET due = ? WHERE one = 1 AND due IS NULL RETURNING due",
        due,
      )
      .toArray().length > 0
  );
}

/** Set the mark to the next due time, or clear it (null). */
function setSweepDue(sql: SqlStorage, due: number | null): void {
  sql
    .exec("UPDATE pulls_sweep SET due = ? WHERE one = 1 RETURNING due", due)
    .toArray();
}

/**
 * When the next kept version expires, or null. Every tombstone has a version of the same time, so
 * this is when the next tombstone is due too.
 */
function selectNextSweepDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>(
      "SELECT MIN(kept_until) AS due FROM pulls_versions",
    )
    .one().due;
}

export type {
  MergedAs,
  MergedHere,
  PullRow,
  ReviewRow,
  ReviewCommentRow,
  PendingReviewRow,
  ThreadRow,
  PullInsert as Insert,
  PullUpdate as Update,
  ReviewInsert,
  ReviewCommentInsert,
  LineOrigin,
  LinePlace,
  Reviewers,
  Spoke,
};
/** Whether a pull request's head or merge is `oid`: what its page shows (pulls_head_oid, pulls_merged_oid). */
function selectShows(sql: SqlStorage, oid: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM pulls WHERE head_oid = ? UNION ALL SELECT 1 FROM pulls WHERE merged_oid = ? LIMIT 1",
        oid,
        oid,
      )
      .toArray().length > 0
  );
}

/** Which of `oids` (a JSON array) a merged pull request has as its head: a seek each (pulls_head_oid). */
function selectMergedHeads(sql: SqlStorage, oids: string): string[] {
  return sql
    .exec<{ oid: string }>(
      "SELECT DISTINCT head_oid AS oid FROM pulls WHERE head_oid IN (SELECT value FROM json_each(?)) AND merged_at IS NOT NULL",
      oids,
    )
    .toArray()
    .map((r) => r.oid);
}

/** A pull merged by one of `oids`: its number, merger and body (pulls_merged_oid). */
type MergedByRow = {
  readonly number: number;
  readonly mergedOid: string;
  readonly mergedById: number;
  readonly mergedByOwnerId: number | null;
  readonly body: string | null;
  /** How it merged ("merge", "squash", "rebase"): a squash's own commits never reach the branch. */
  readonly mergeMethod: string | null;
  /** Its head as it merged: where a squash's own commits are walked from. */
  readonly headOid: string;
};

function selectMergedBy(
  sql: SqlStorage,
  oids: readonly string[],
): MergedByRow[] {
  return sql
    .exec<MergedByRow>(
      "SELECT p.number, p.merged_oid AS mergedOid, p.merged_by_id AS mergedById, " +
        "p.merged_by_owner_id AS mergedByOwnerId, i.body, p.merge_method AS mergeMethod, p.head_oid AS headOid " +
        "FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.merged_oid IN (SELECT value FROM json_each(?)) AND p.merged_by_id <> 0",
      JSON.stringify(oids),
    )
    .toArray();
}

/**
 * What the pull requests keep reachable (reclaim's roots, packs/reclaim-ops.ts): each one's head
 * and base, and the commit a merge made, until a removal lets go of them (let_go_at). A head from a
 * fork is the base's only copy once merged. And a fork head stored here (fork_pull_heads): the last
 * stored, until the transaction that lists the next one's pack, which leaves out what it reaches.
 * SELECTs of `oid` that reclaim runs inside its own SQL.
 */
const rootsWhere = (which: string): readonly string[] => [
  `SELECT rowid AS k, head_oid AS oid FROM pulls WHERE let_go_at IS NULL AND ${which}`,
  `SELECT rowid AS k, base_oid AS oid FROM pulls WHERE let_go_at IS NULL AND ${which}`,
  `SELECT rowid AS k, merged_oid AS oid FROM pulls WHERE merged_oid IS NOT NULL AND let_go_at IS NULL AND ${which}`,
];
/** The stored fork heads (fork_pull_heads) of the pulls `which` says. */
const heldWhere = (which: string): string =>
  `SELECT h.rowid AS k, h.held_oid AS oid FROM fork_pull_heads h JOIN pulls ON pulls.number = h.number WHERE h.held_oid IS NOT NULL AND pulls.let_go_at IS NULL AND ${which}`;
/**
 * Every stored fork head is a root, without asking its pull: letting go of a pull deletes its row in
 * the same transaction (letGo), and no copy stores one after (forks-copy.ts). So this reads one
 * table, and that table's triggers log all there is to it (migrations/fork-pull-heads).
 */
const ROOTS: readonly string[] = [
  ...rootsWhere("true"),
  "SELECT rowid AS k, held_oid AS oid FROM fork_pull_heads WHERE held_oid IS NOT NULL",
];

/**
 * ROOTS in two, for removing a commit for good (packs/holders.ts): what open pulls keep, which only
 * a person can clear, and what closed and merged ones do. One is the other's exact opposite, so no
 * pull is in neither.
 */
const OPEN =
  "merged_at IS NULL AND EXISTS (SELECT 1 FROM issues i WHERE i.number = pulls.number AND i.state = 'open')";
const OPEN_ROOTS: readonly string[] = [
  ...rootsWhere(`(${OPEN})`),
  heldWhere(`(${OPEN})`),
];
const DONE_ROOTS: readonly string[] = [
  ...rootsWhere(`NOT (${OPEN})`),
  heldWhere(`NOT (${OPEN})`),
];

/**
 * The pulls, open or done (closed or merged) as `which` says, whose head, base, merge or stored fork head is one of
 * `oids` (a JSON array, at most a few hundred), by number, with the one it is. Those let go of
 * already are left out: they hold nothing. One scan.
 */
function selectPullsAt(
  sql: SqlStorage,
  oids: string,
  which: "open" | "done",
): { readonly number: number; readonly oid: string }[] {
  return sql
    .exec<{ number: number; oid: string }>(
      `SELECT number, CASE WHEN head_oid IN (SELECT value FROM json_each(?1)) THEN head_oid WHEN base_oid IN (SELECT value FROM json_each(?1)) THEN base_oid WHEN merged_oid IN (SELECT value FROM json_each(?1)) THEN merged_oid ELSE (SELECT h.held_oid FROM fork_pull_heads h WHERE h.number = pulls.number) END AS oid FROM pulls WHERE let_go_at IS NULL AND ${which === "open" ? `(${OPEN})` : `NOT (${OPEN})`} AND (head_oid IN (SELECT value FROM json_each(?1)) OR base_oid IN (SELECT value FROM json_each(?1)) OR merged_oid IN (SELECT value FROM json_each(?1)) OR number IN (SELECT h.number FROM fork_pull_heads h WHERE h.held_oid IN (SELECT value FROM json_each(?1)))) ORDER BY number`,
      oids,
    )
    .toArray();
}

/**
 * The commits review comments were made on that still carry diff text (a hunk), for removing a
 * commit for good (packs/removal-ops.ts): a hunk of a commit that descends from it may quote it.
 * SELECTs of `oid` run inside packs' SQL, as ROOTS are; never roots for reclaim. The ones written here:
 * those copied from GitHub are looked at after them (COPIED_COMMENT_ROOTS), since most of their commits were
 * never here, and an answer names only its first 500 it couldn't read.
 */
const COMMENT_ROOTS: readonly string[] = [
  "SELECT rowid AS k, original_commit_oid AS oid FROM review_comments WHERE diff_hunk != '' AND github_id IS NULL",
  "SELECT rowid AS k, commit_oid AS oid FROM pending_comments WHERE diff_hunk != ''",
];

/** The same, for the comments copied from GitHub. */
const COPIED_COMMENT_ROOTS: readonly string[] = [
  "SELECT rowid AS k, original_commit_oid AS oid FROM review_comments WHERE diff_hunk != '' AND github_id IS NOT NULL",
];

/**
 * The comments whose hunk is of a commit in ?1: made there, or in a thread whose first comment was, as a
 * reply carries its thread's hunk. Not by `commit_oid`, which follows the line and not the hunk.
 */
const HUNKS_AT =
  "diff_hunk != '' AND (original_commit_oid IN (SELECT value FROM json_each(?1)) OR root_id IN " +
  "(SELECT comment_id FROM review_comments WHERE original_commit_oid IN (SELECT value FROM json_each(?1))))";

/** Every review comment and draft of one: what each query below reads, since a removal is too rare to index for. */
function countComments(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>(
      "SELECT (SELECT count(*) FROM review_comments) + (SELECT count(*) FROM pending_comments) AS n",
    )
    .one().n;
}

/** Whether any comment written here still carries a hunk: COMMENT_ROOTS has a root. */
function hasCommentRoots(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM review_comments WHERE diff_hunk != '' AND github_id IS NULL UNION ALL SELECT 1 FROM pending_comments WHERE diff_hunk != '' LIMIT 1",
      )
      .toArray().length > 0
  );
}

/**
 * Clear the hunks of the comments made on any of `oids` (a JSON array, at most a few hundred): their
 * commits descend from one removed for good. → how many comments.
 */
function clearHunksAt(sql: SqlStorage, oids: string): number {
  return (
    sql.exec(
      "UPDATE review_comments SET diff_hunk = '' WHERE " + HUNKS_AT,
      oids,
    ).rowsWritten +
    sql.exec(
      "UPDATE pending_comments SET diff_hunk = '' WHERE diff_hunk != '' AND commit_oid IN (SELECT value FROM json_each(?1))",
      oids,
    ).rowsWritten
  );
}

/**
 * How many comments with a hunk were made on any of `oids` (a JSON array): those made here. Copied ones are on
 * commits that mostly never were (countCopiedHunks).
 */
function countHunksAt(sql: SqlStorage, oids: string): number {
  return sql
    .exec<{ n: number }>(
      "SELECT (SELECT count(*) FROM review_comments WHERE github_id IS NULL AND " +
        HUNKS_AT +
        ") + (SELECT count(*) FROM pending_comments WHERE diff_hunk != '' AND commit_oid IN (SELECT value FROM json_each(?1))) AS n",
      oids,
    )
    .one().n;
}

/** How many line comments copied from GitHub still carry a hunk. It reads the copied ones alone. */
function countCopiedHunks(sql: SqlStorage): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM review_comments WHERE github_id IS NOT NULL AND diff_hunk != ''",
    )
    .one().n;
}

/**
 * Why pull `number` holds no commits here, so it has no diff and can't be reopened: a removal let go of them,
 * or it was copied without them. Undefined while it holds them.
 */
function letGoWhy(
  sql: SqlStorage,
  number: number,
): Pulls.CommitsGone | undefined {
  const [row] = sql
    .exec<{ why: "copied" | null }>(
      "SELECT let_go_why AS why FROM pulls WHERE number = ? AND let_go_at IS NOT NULL",
      number,
    )
    .toArray();
  return row === undefined ? undefined : (row.why ?? "removed");
}

/** Whether pull `number` holds no commits here, for either reason. */
const isLetGo = (sql: SqlStorage, number: number): boolean =>
  letGoWhy(sql, number) !== undefined;

/**
 * A removal lets go of closed or merged pull `number`'s commits, at `at`: it keeps none reachable
 * from now on, and the copies of its diff go, its review comments' and pending comments' hunks and
 * the discarded pending reviews kept for restoring. → the kept versions' bytes it freed, which come
 * off the repository's stored bytes; null if it isn't one (open, or let go already). In the
 * caller's transaction.
 */
function letGo(sql: SqlStorage, number: number, at: number): number | null {
  const done =
    sql.exec(
      `UPDATE pulls SET let_go_at = ?, commits_apart = 0 WHERE number = ? AND let_go_at IS NULL AND NOT (${OPEN})`,
      at,
      number,
    ).rowsWritten > 0;
  if (!done) return null;
  ForksSql.dropPullHead(sql, number);
  sql.exec(
    "UPDATE review_comments SET diff_hunk = '' WHERE number = ? AND diff_hunk != ''",
    number,
  );
  sql.exec(
    "UPDATE pending_comments SET diff_hunk = '' WHERE diff_hunk != '' AND review_id IN (SELECT review_id FROM pending_reviews WHERE number = ?)",
    number,
  );
  return sql
    .exec<{ bytes: number }>(
      "DELETE FROM pulls_versions WHERE thing_id LIKE 'pending/%' AND json_extract(prior, '$.number') = ? RETURNING bytes",
      number,
    )
    .toArray()
    .reduce((n, r) => n + r.bytes, 0);
}

/** The newest pulls' heads, at most `limit`; not a let-go pull's, which is gone. */
function selectHeads(sql: SqlStorage, limit: number): Repo.Oid[] {
  return sql
    .exec<{ oid: string }>(
      "SELECT head_oid AS oid FROM pulls WHERE let_go_at IS NULL ORDER BY number DESC LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => r.oid);
}

/** The open pulls whose head is `oid`, by number, at most `limit` (the pulls_head_oid index). */
function selectOpenAtHead(
  sql: SqlStorage,
  oid: Repo.Oid,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT p.number FROM pulls p JOIN issues i ON i.number = p.number " +
        "WHERE p.head_oid = ? AND p.merged_at IS NULL AND i.state = 'open' ORDER BY p.number LIMIT ?",
      oid,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * review_verdicts built again from the reviews a restore brought, a page past review `after` at a
 * time, in the order they were made (keepVerdict): an export leaves it out as derived. How many it
 * took, and the last id.
 */
function keepVerdictsFrom(
  sql: SqlStorage,
  after: number,
  limit: number,
): { readonly taken: number; readonly last: number | undefined } {
  const page = sql
    .exec<{
      reviewId: number;
      number: number;
      authorId: number;
      state: string;
    }>(
      "SELECT review_id AS reviewId, number, author_id AS authorId, state FROM reviews WHERE review_id > ? AND author_outside IS NULL ORDER BY review_id LIMIT ?",
      after,
      limit,
    )
    .toArray();
  for (const r of page)
    keepVerdict(sql, r.number, r.authorId, r.reviewId, r.state);
  return { taken: page.length, last: page.at(-1)?.reviewId };
}

/** Open pull requests from `branch` of repository `repoId`, or into it, newest first. */
function selectOpenAt(
  sql: SqlStorage,
  repoId: number,
  branch: string,
  limit: number,
): {
  readonly number: number;
  readonly title: string;
  readonly head_ref: string;
  readonly base_ref: string;
  readonly draft: number;
}[] {
  return sql
    .exec<{
      number: number;
      title: string;
      head_ref: string;
      base_ref: string;
      draft: number;
    }>(
      `SELECT p.number, i.title, p.head_ref, p.base_ref, p.draft
       FROM pulls p JOIN issues i ON i.number = p.number
       WHERE i.state = 'open' AND ((p.head_ref = ? AND p.head_repo_id = ?) OR p.base_ref = ?)
       ORDER BY p.number DESC LIMIT ?`,
      branch,
      repoId,
      branch,
      limit,
    )
    .toArray();
}

export {
  resolvedOf,
  selectMergedHeads,
  selectOpenAt,
  keepVerdictsFrom,
  selectOpenRequestsOf,
  selectOpenRequestsOn,
  selectShows,
  selectReviewCounts,
  ROOTS,
  OPEN_ROOTS,
  selectPullsAt,
  isLetGo,
  letGo,
  letGoWhy,
  COMMENT_ROOTS,
  COPIED_COMMENT_ROOTS,
  countComments,
  hasCommentRoots,
  clearHunksAt,
  countCopiedHunks,
  countHunksAt,
  DONE_ROOTS,
  selectHeads,
  selectDrafts,
  selectOpenAtHead,
  selectMergedBy,
  selectLatestVerdicts,
  selectCommenters,
  selectRevision,
  selectHeadFirstAt,
  selectHeadAt,
  selectBaseLeft,
  selectBaseSince,
  selectLastRead,
  selectBaseTold,
  putBaseTold,
  pullsMigrations as migrations,
  armSweep,
  setSweepDue,
  selectNextSweepDue,
  VERSIONS_TABLE,
  nextId,
  insertPull as insert,
  selectOpenProposal,
  selectAct,
  updatePull as update,
  selectPullRow as selectRow,
  headGoneWhy,
  selectPull as select,
  selectPulls as list,
  selectAllowing,
  selectMaintained,
  selectNewestFrom,
  selectOpenPullsWithHead,
  selectMergedFrom,
  selectPullsHeadedIn,
  selectGoneHeadedIn,
  markHeadKept,
  clearHeadKept,
  selectOpenPullsForHeads,
  selectProposedAt,
  selectCommitPulls,
  selectBroughtBy,
  insertPullCommits as insertCommits,
  selectUnkeptPull as selectUnkept,
  markCommitsKept,
  selectMergedAs,
  selectNoted,
  selectMergedInto,
  selectMergedWithHead,
  selectMergedAtHead,
  insertRevision,
  selectLastPushAt,
  selectLastRequestAt,
  selectAskersSince,
  selectRequestedAt,
  selectReviewers,
  countReviewers,
  insertReviewer,
  selectRequested,
  deleteReviewer,
  insertReview,
  selectReviewRow,
  selectReviews,
  selectOpenedHereAt,
  selectChangesAsked,
  selectReviewerVerdicts,
  selectReview,
  selectDraft,
  MAX_VERDICTS,
  verdictsFull,
  selectVerdicts,
  selectNotCounted,
  selectPusher,
  countUnresolvedThreads,
  selectStanding,
  selectStaleApprovals,
  wasDismissedByGithost,
  baseChangedSince,
  selectHeadAct,
  selectRevisionOf,
  updateReview,
  selectSpoken,
  selectAnswerable,
  insertReviewComment,
  lineOf,
  selectReviewCommentRow,
  countFreshLines,
  selectReviewComment,
  selectKeptReviewComment,
  selectReviewCommentsOf,
  selectRepoReviewComments,
  selectReviewComments,
  updateReviewCommentBody,
  markReviewCommentDeleted,
  selectBaseAt,
  hasLineComments,
  selectLineOrigins,
  placeLines,
  outdateUnplaced,
  hasFileComments,
  outdateFileComments,
  selectThreadRoot,
  selectCommentBodies,
  setApplied,
  selectThreadRow,
  updateThread,
  selectThreads,
  purgeReviewComments,
  selectPendingReview,
  insertPendingReview,
  updatePendingBody,
  selectPendingComments,
  selectPendingCommentIds,
  insertPendingComment,
  isPendingComment,
  updatePendingComment,
  deletePendingComment,
  deletePendingReview,
  selectSessions,
  selectOutgoing,
  insertOutgoing,
  deleteOutgoing,
  authorsMoveOf,
  toldConflictOf,
  fromReviewRow,
  waitingOnOf,
};
