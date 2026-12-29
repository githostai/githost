// The issues aspect's tables (migrations/issues). Only this module writes them. Every cursor is
// read (`.one()` / `.toArray()`), so no RETURNING is left unread to break the next transaction.
// Tables hold no repo_id: the Domain is the repository, so reads fill `repoId` from the caller.
import { isAgentId } from "@githost/directory/read";
import { AGENT_IDS } from "@githost/directory/read";
import { errorText } from "@githost/lib/failure-line";
import * as ActedSql from "../acted/acted-sql.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import * as Acts from "../acts/acts.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import migration0024 from "../../migrations/issues/0024-tables.sql";
import migration0025 from "../../migrations/issues/0025-no-paths.sql";
import migration0026 from "../../migrations/issues/0026-no-imports.sql";
import migration0027 from "../../migrations/issues/0027-by-time.sql";
import migration0028 from "../../migrations/issues/0028-milestone-counts.sql";
import migration0029 from "../../migrations/issues/0029-list-orders.sql";
import migration0030 from "../../migrations/issues/0030-hidden.sql";
import migration0031 from "../../migrations/issues/0031-no-source-titles.sql";
import migration0032 from "../../migrations/issues/0032-asks.sql";
import migration0033 from "../../migrations/issues/0033-reactors.sql";
import migration0034 from "../../migrations/issues/0034-acts.sql";
import migration0035 from "../../migrations/issues/0035-comments-changed.sql";
import migration0036 from "../../migrations/issues/0036-pinned.sql";
import migration0037 from "../../migrations/issues/0037-outside.sql";
import migration0038 from "../../migrations/issues/0038-last-edited.sql";
import migration0039 from "../../migrations/issues/0039-renamed.sql";
import issueDependencies0002 from "../../migrations/issue-dependencies/0002-tables.sql";
import eventTitles0001 from "../../migrations/event-titles/0001-out-of-the-log.sql";
import issueLinks0002 from "../../migrations/issue-links/0002-tables.sql";
import * as CiDispatchSql from "../ci/ci-dispatch-sql.ts";
import * as CiRunsSql from "../ci/ci-runs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { accountOf, outsiderOf, storedOutside } from "./outside.ts";
import * as Issues from "./issues.ts";
import * as CommentOrder from "./comment-order.ts";
import * as IssuesListSql from "./issues-list-sql.ts";
import * as IssuesReach from "./issues-reach.ts";
import * as IssuesRefs from "./issues-refs.ts";

const issuesMigrations: readonly Migration[] = [
  { aspect: "issues", version: 24, name: "tables", sql: migration0024 },
  { aspect: "issues", version: 25, name: "no-paths", sql: migration0025 },
  { aspect: "issues", version: 26, name: "no-imports", sql: migration0026 },
  { aspect: "issues", version: 27, name: "by-time", sql: migration0027 },
  {
    aspect: "issues",
    version: 28,
    name: "milestone-counts",
    sql: migration0028,
  },
  { aspect: "issues", version: 29, name: "list-orders", sql: migration0029 },
  { aspect: "issues", version: 30, name: "hidden", sql: migration0030 },
  {
    aspect: "issues",
    version: 31,
    name: "no-source-titles",
    sql: migration0031,
  },
  { aspect: "issues", version: 32, name: "asks", sql: migration0032 },
  { aspect: "issues", version: 33, name: "reactors", sql: migration0033 },
  { aspect: "issues", version: 34, name: "acts", sql: migration0034 },
  {
    aspect: "issues",
    version: 35,
    name: "comments-changed",
    sql: migration0035,
  },
  { aspect: "issues", version: 36, name: "pinned", sql: migration0036 },
  { aspect: "issues", version: 37, name: "outside", sql: migration0037 },
  { aspect: "issues", version: 38, name: "last-edited", sql: migration0038 },
  { aspect: "issues", version: 39, name: "renamed", sql: migration0039 },
  {
    aspect: "issue-dependencies",
    version: 2,
    name: "tables",
    sql: issueDependencies0002,
  },
  { aspect: "issue-links", version: 2, name: "tables", sql: issueLinks0002 },
  {
    aspect: "event-titles",
    version: 1,
    name: "out-of-the-log",
    sql: eventTitles0001,
  },
];

/** The aspect's versions table (@githost/lib/versions). */
const VERSIONS_TABLE = "issues_versions";

// ---- rows ----

type IssueRow = {
  readonly number: number;
  readonly isPull: number;
  readonly title: string;
  readonly body: string;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorVia: string | null;
  readonly authorViaApp: number | null;
  readonly authorRelation: string;
  readonly state: string;
  readonly stateReason: string | null;
  readonly locked: number;
  readonly lockReason: string | null;
  readonly milestone: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly closedById: number | null;
  readonly closedByOwnerId: number | null;
  readonly authorOutside: string | null;
  readonly closedByOutside: string | null;
  readonly editedAt: number | null;
  readonly editedBy: number | null;
  readonly mergedAt: number | null;
  readonly version: number;
  readonly comments: number;
  /** Its parent's number (migration 13); null for none. */
  readonly parent: number | null;
  /** Its parent in another repository, `[repoId, number]` as JSON (migrations/issue-links); null for none. */
  readonly parentElsewhere: string | null;
  /** Its sub-issues, and those of them closed. */
  readonly subTotal: number;
  readonly subClosed: number;
  /** Its dependencies, open and all (migrations/issue-dependencies). */
  readonly blockedByOpen: number;
  readonly blockedByTotal: number;
  readonly blockingOpen: number;
  readonly blockingTotal: number;
  /** Its type's id (migration 15); null for none. */
  readonly typeId: number | null;
};

const ISSUE_COLUMNS =
  "i.number, i.is_pull AS isPull, i.title, i.body, i.author_id AS authorId, " +
  "i.author_owner_id AS authorOwnerId, i.author_via AS authorVia, i.author_via_app AS authorViaApp, i.author_relation AS authorRelation, i.state, " +
  "i.state_reason AS stateReason, i.locked, i.lock_reason AS lockReason, i.milestone, " +
  "i.created_at AS createdAt, i.updated_at AS updatedAt, i.closed_at AS closedAt, " +
  "i.closed_by_id AS closedById, i.closed_by_owner_id AS closedByOwnerId, " +
  "i.author_outside AS authorOutside, i.closed_by_outside AS closedByOutside, " +
  "i.merged_at AS mergedAt, i.edited_at AS editedAt, i.edited_by AS editedBy, i.version, i.board_state AS boardState, i.board_rank AS boardRank, " +
  // Kept on the row: a read counts nothing.
  "i.comments, i.parent, i.sub_total AS subTotal, i.sub_closed AS subClosed, " +
  "i.blocked_by_open AS blockedByOpen, i.blocked_by_total AS blockedByTotal, " +
  "i.blocking_open AS blockingOpen, i.blocking_total AS blockingTotal, " +
  "i.type_id AS typeId, " +
  // A parent in another repository (migrations/issue-links): one seek on its key.
  "(SELECT json_array(e.repo_id, e.parent) FROM issue_parents_elsewhere e WHERE e.number = i.number) AS parentElsewhere";

type LabelRow = {
  readonly labelId: number;
  readonly name: string;
  readonly color: string;
  readonly description: string | null;
  readonly isDefault: number;
  readonly deletedAt: number | null;
};

const LABEL_COLUMNS =
  "l.label_id AS labelId, l.name, l.color, l.description, l.is_default AS isDefault, l.deleted_at AS deletedAt";

type MilestoneRow = {
  readonly number: number;
  readonly title: string;
  readonly description: string | null;
  readonly state: string;
  readonly dueOn: number | null;
  readonly creatorId: number;
  readonly creatorOwnerId: number | null;
  readonly creatorOutside: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly deletedAt: number | null;
  readonly openIssues: number;
  readonly closedIssues: number;
};

const MILESTONE_COLUMNS =
  "m.number, m.title, m.description, m.state, m.due_on AS dueOn, m.creator_id AS creatorId, " +
  "m.creator_owner_id AS creatorOwnerId, m.creator_outside AS creatorOutside, m.created_at AS createdAt, m.updated_at AS updatedAt, " +
  "m.closed_at AS closedAt, m.deleted_at AS deletedAt, " +
  // Kept by triggers (migrations/issues/0028), so a milestone reads its count's row, not its issues.
  "COALESCE((SELECT c.open FROM milestone_counts c WHERE c.number = m.number), 0) AS openIssues, " +
  "COALESCE((SELECT c.closed FROM milestone_counts c WHERE c.number = m.number), 0) AS closedIssues";

type CommentRow = {
  readonly commentId: number;
  readonly number: number;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorVia: string | null;
  readonly authorViaApp: number | null;
  readonly authorOutside: string | null;
  readonly authorRelation: string;
  readonly body: string;
  readonly createdAt: number;
  readonly updatedAt: number | null;
  readonly deletedAt: number | null;
  readonly version: number;
  readonly reach: string | null;
  readonly act: number | null;
  readonly pinnedAt: number | null;
  readonly pinnedBy: number | null;
  readonly editedAt: number | null;
  readonly editedBy: number | null;
};

const COMMENT_COLUMNS =
  "comment_id AS commentId, number, author_id AS authorId, author_owner_id AS authorOwnerId, " +
  "author_via AS authorVia, author_via_app AS authorViaApp, author_outside AS authorOutside, author_relation AS authorRelation, body, created_at AS createdAt, updated_at AS updatedAt, " +
  "deleted_at AS deletedAt, version, reach, act, pinned_at AS pinnedAt, pinned_by AS pinnedBy, " +
  "edited_at AS editedAt, edited_by AS editedBy";

const EVENT_COLUMNS =
  "event_id AS eventId, number, actor_id AS actorId, actor_owner_id AS actorOwnerId, " +
  "actor_via AS actorVia, actor_via_app AS actorViaApp, actor_outside AS actorOutside, at, data";

type EventRow = {
  readonly eventId: number;
  readonly number: number;
  readonly actorId: number | null;
  readonly actorOwnerId: number | null;
  readonly actorVia: string | null;
  readonly actorViaApp: number | null;
  readonly actorOutside: string | null;
  readonly at: number;
  readonly data: string;
};

// ---- conversions ----

const STATES: readonly Issues.State[] = ["open", "closed"];
const STATE_REASONS: readonly Issues.StateReason[] = [
  "completed",
  "not_planned",
  "reopened",
  "duplicate",
];
const LOCK_REASONS: readonly Issues.LockReason[] = [
  "off-topic",
  "too heated",
  "resolved",
  "spam",
];
const RELATIONS: readonly Issues.AuthorRelation[] = [
  "owner",
  "member",
  "collaborator",
  "contributor",
  "first-time",
  "none",
];

/** `v` if it's one of `values`, else `fallback`: a stored string read back into its union. */
function oneOf<T extends string>(
  values: readonly T[],
  v: string | null,
  fallback: T,
): T {
  return values.find((x) => x === v) ?? fallback;
}

function orNull<T extends string>(
  values: readonly T[],
  v: string | null,
): T | null {
  return values.find((x) => x === v) ?? null;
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

function noReactions(): Issues.ReactionCounts {
  return {
    total: 0,
    counts: {
      "+1": 0,
      "-1": 0,
      laugh: 0,
      confused: 0,
      heart: 0,
      hooray: 0,
      rocket: 0,
      eyes: 0,
    },
  };
}

function fromLabelRow(repoId: number, row: LabelRow): Issues.LabelVal {
  return {
    repoId,
    labelId: row.labelId,
    name: row.name,
    color: row.color,
    description: row.description,
    isDefault: row.isDefault !== 0,
  };
}

function fromMilestoneRow(
  repoId: number,
  row: MilestoneRow,
): Issues.MilestoneVal {
  return {
    repoId,
    number: row.number,
    title: row.title,
    description: row.description,
    dueOn: row.dueOn,
    state: oneOf(STATES, row.state, "open"),
    creator:
      outsiderOf(row.creatorOutside) ??
      actorOf(row.creatorId, row.creatorOwnerId),
    openIssues: row.openIssues,
    closedIssues: row.closedIssues,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    closedAt: row.closedAt,
  };
}

function fromCommentRow(
  repoId: number,
  row: CommentRow,
  reactions: Issues.ReactionCounts,
): Issues.CommentVal {
  return {
    repoId,
    commentId: row.commentId,
    issue: row.number,
    author:
      outsiderOf(row.authorOutside) ??
      actorOf(row.authorId, row.authorOwnerId, row.authorVia, row.authorViaApp),
    authorRelation: oneOf(RELATIONS, row.authorRelation, "none"),
    body: row.body,
    reactions,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: String(row.version),
    ...editedField(row),
    ...(row.pinnedAt === null || row.pinnedBy === null
      ? {}
      : { pin: { at: row.pinnedAt, by: row.pinnedBy } }),
    ...reachField(row.reach),
    ...(row.act === null ? {} : { act: row.act }),
  };
}

/** Who last changed its words: present only once somebody has. */
function editedField(row: {
  readonly editedAt: number | null;
  readonly editedBy: number | null;
}): { readonly edited?: Issues.LastEdit } {
  return row.editedAt === null
    ? {}
    : { edited: { at: row.editedAt, by: row.editedBy ?? undefined } };
}

/** A comment's `reach` and `waits`: each present only when it asked an agent to look now, or left one waiting. */
function reachField(stored: string | null): {
  readonly reach?: readonly Issues.ReachMark[];
  readonly waits?: readonly Repo.AccountId[];
} {
  const reach = IssuesReach.marksOf(stored);
  const waits = IssuesReach.waitingOf(stored);
  return {
    ...(reach.length > 0 ? { reach } : {}),
    ...(waits.length > 0 ? { waits } : {}),
  };
}

/** A stored event, with a cross-reference's source read beside it. */
function fromEventRow(
  sql: SqlStorage,
  repoId: number,
  row: EventRow,
): Issues.EventVal {
  const data = eventData(row.data);
  return {
    eventId: row.eventId,
    issue: row.number,
    actor:
      row.actorId === null
        ? null
        : (outsiderOf(row.actorOutside) ??
          actorOf(
            row.actorId,
            row.actorOwnerId,
            row.actorVia,
            row.actorViaApp,
          )),
    at: row.at,
    data,
    source:
      data.event === "cross-referenced"
        ? selectSource(sql, repoId, row.number, data)
        : null,
  };
}

/**
 * A cross-reference's source: read here when it's in this repository. Of one elsewhere, only which it
 * is: a front reads the rest where it is, for its viewer. `draft` is the pulls aspect's, which fills it (PullsOps.withDrafts); this
 * aspect leaves it null.
 */
function selectSource(
  sql: SqlStorage,
  repoId: number,
  /** The issue or pull request it named. */
  target: number,
  data: Extract<Issues.EventData, { event: "cross-referenced" }>,
): Issues.Source {
  const { sourceRepoId, sourceNumber: number } = data;
  if (sourceRepoId !== repoId)
    return {
      repoId: sourceRepoId,
      number,
      title: null,
      isPull: data.sourceIsPull ?? null,
      author: null,
      state: null,
      draft: null,
      mergedAt: null,
      closedAt: null,
      sentence: null,
    };
  const [row] = sql
    .exec<{
      title: string;
      isPull: number;
      authorId: number;
      state: string;
      mergedAt: number | null;
      closedAt: number | null;
    }>(
      "SELECT title, is_pull AS isPull, author_id AS authorId, state, merged_at AS mergedAt, closed_at AS closedAt FROM issues WHERE number = ?",
      number,
    )
    .toArray();
  const sentence = sentenceFrom(
    sql,
    target,
    number,
    data.sourceComment ?? null,
  );
  return {
    repoId: sourceRepoId,
    number,
    title: row?.title ?? null,
    isPull: row === undefined ? null : row.isPull !== 0,
    author: row?.authorId ?? null,
    state: row === undefined ? null : oneOf(STATES, row.state, "open"),
    draft: null,
    mergedAt: row?.mergedAt ?? null,
    closedAt: row?.closedAt ?? null,
    sentence: sentence === "" ? null : sentence,
  };
}

/** How many of a source's comments are searched for one that names an issue its first text no longer does. */
const NAMING_COMMENTS = 100;

/**
 * The words by which issue or pull request `source` here names `target`, as they stand: in the text
 * that first did (comment `commentId`, or null for its body), else, since a source is recorded once
 * however many of its texts name the target, in its body or the first of its first NAMING_COMMENTS
 * comments that does. Empty when none of those names it.
 */
function sentenceFrom(
  sql: SqlStorage,
  target: number,
  source: number,
  commentId: number | null,
): string {
  const naming = (query: string, ...args: (number | string)[]) => {
    for (const { body } of sql.exec<{ body: string }>(query, ...args)) {
      const sentence = IssuesRefs.sentenceNaming(body, target);
      if (sentence !== undefined) return sentence;
    }
    return undefined;
  };
  return (
    (commentId === null
      ? undefined
      : naming(
          "SELECT body FROM issue_comments WHERE comment_id = ? AND deleted_at IS NULL",
          commentId,
        )) ??
    naming("SELECT body FROM issues WHERE number = ?", source) ??
    naming(
      "SELECT body FROM (SELECT body FROM issue_comments WHERE number = ? AND deleted_at IS NULL " +
        "ORDER BY created_at, comment_id LIMIT ?) WHERE body || ' ' GLOB '*#' || ? || '[^0-9]*'",
      source,
      NAMING_COMMENTS,
      String(target),
    ) ??
    ""
  );
}

function eventData(data: string): Issues.EventData {
  const parsed: unknown = JSON.parse(data);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "event" in parsed &&
    typeof parsed.event === "string"
  )
    return parsed as Issues.EventData;
  throw new Error("issue_events row without an event: " + data);
}

// ---- numbers ----

/** The next number in the repository's one sequence, given to `kind`. */
function allocateNumber(
  sql: SqlStorage,
  kind: Issues.NumberKind,
  now: number,
): number {
  return sql
    .exec<{ number: number }>(
      "INSERT INTO issue_numbers (kind, at) VALUES (?, ?) RETURNING number",
      kind,
      now,
    )
    .one().number;
}

// ---- issues ----

/** What a new issue row holds. Its number comes from allocateNumber. */
type IssueInsert = Omit<Issues.Def, "author"> & {
  readonly author: Repo.Actor;
  readonly isPull: boolean;
  readonly authorRelation: Issues.AuthorRelation;
  /** Who opened it, as they stood; null for a pull request, whose own row keeps it (pulls.act). */
  readonly act: Acts.Def | null;
  readonly milestone: number | null;
  readonly createdAt: Repo.Millis;
};

function insertIssue(sql: SqlStorage, issue: IssueInsert): void {
  sql
    .exec(
      "INSERT INTO issues (number, is_pull, title, body, author_id, author_owner_id, author_via, " +
        "author_via_app, author_relation, act, milestone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
      issue.number,
      issue.isPull ? 1 : 0,
      issue.title,
      issue.body,
      issue.author.accountId,
      issue.author.ownerId,
      issue.author.via ?? null,
      issue.author.viaApp ?? null,
      issue.authorRelation,
      issue.act === null ? null : ActsSql.put(sql, issue.act),
      issue.milestone,
      issue.createdAt,
      issue.createdAt,
    )
    .toArray();
  subscribe(
    sql,
    issue.number,
    [issue.author.accountId],
    "author",
    issue.createdAt,
  );
}

/** The issue row's key within this Domain's tables (the Domain is the repository). */
type IssueRowKey = { readonly number: number };

/** The fields of the issue row a write may change; each undefined one is left alone. */
type IssueUpdate = IssueRowKey & {
  /** How its author stands, when they rewrote its title or body themselves. */
  readonly authorRelation?: Issues.AuthorRelation | undefined;
  readonly title?: string | undefined;
  /** Its new words, with who changed them; `edited` undefined where only ticks differ, which leaves the last as it was. */
  readonly body?:
    | { readonly text: string; readonly edited: Issues.LastEdit | undefined }
    | undefined;
  readonly state?: Issues.State | undefined;
  readonly stateReason?: Issues.StateReason | null | undefined;
  readonly locked?: boolean | undefined;
  readonly lockReason?: Issues.LockReason | null | undefined;
  readonly milestone?: number | null | undefined;
  readonly closedAt?: Repo.Millis | null | undefined;
  readonly closedBy?: Repo.Actor | null | undefined;
  readonly mergedAt?: Repo.Millis | null | undefined;
  /** Comments added (1) or taken away (-1, a delete) by the write this update ends: the row's count moves with it. */
  readonly commentsDelta?: 1 | -1 | undefined;
  readonly updatedAt: Repo.Millis;
};

/**
 * Change the issue row; bumps its version and updated_at (never backwards). A state that changes
 * moves its parent's count of closed sub-issues with it, and the open counts of the issues it blocks
 * and is blocked by, so every close and reopen keeps them. Returns the open issues here that a close
 * left with nothing open blocking them (countState), lowest first: empty for any other write.
 */
function updateIssue(sql: SqlStorage, update: IssueUpdate): readonly number[] {
  const columns: string[] = [];
  const values: (string | number | null)[] = [];
  let unblocked: readonly number[] = [];
  if (update.state !== undefined) {
    // Before the row's own update, which this reads the old state from: nothing when the state
    // stays or there's no parent.
    sql
      .exec(
        "UPDATE issues SET sub_closed = sub_closed + (CASE WHEN ?1 = 'closed' THEN 1 ELSE -1 END) " +
          "WHERE number = (SELECT parent FROM issues WHERE number = ?2 AND state <> ?1) RETURNING number",
        update.state,
        update.number,
      )
      .toArray();
    unblocked = countState(sql, update.number, update.state);
    stateTold(sql, update.number, update.state, update.updatedAt);
  }
  if (update.commentsDelta !== undefined) {
    columns.push("comments = comments + ?");
    values.push(update.commentsDelta);
  }
  if (update.title !== undefined) {
    columns.push("title = ?");
    values.push(update.title);
  }
  if (update.body !== undefined) {
    columns.push("body = ?");
    values.push(update.body.text);
    const { edited } = update.body;
    if (edited !== undefined) {
      columns.push("edited_at = ?", "edited_by = ?");
      values.push(edited.at, edited.by ?? null);
    }
  }
  if (update.authorRelation !== undefined) {
    columns.push("author_relation = ?");
    values.push(update.authorRelation);
  }
  if (update.state !== undefined) {
    columns.push("state = ?");
    values.push(update.state);
  }
  if (update.stateReason !== undefined) {
    columns.push("state_reason = ?");
    values.push(update.stateReason);
  }
  if (update.locked !== undefined) {
    columns.push("locked = ?");
    values.push(update.locked ? 1 : 0);
  }
  if (update.lockReason !== undefined) {
    columns.push("lock_reason = ?");
    values.push(update.lockReason);
  }
  if (update.milestone !== undefined) {
    columns.push("milestone = ?");
    values.push(update.milestone);
  }
  if (update.closedAt !== undefined) {
    columns.push("closed_at = ?");
    values.push(update.closedAt);
  }
  if (update.closedBy !== undefined) {
    columns.push(
      "closed_by_id = ?",
      "closed_by_owner_id = ?",
      // Whoever closes or reopens it here, it's no longer closed by who closed it on GitHub.
      "closed_by_outside = NULL",
    );
    values.push(
      update.closedBy?.accountId ?? null,
      update.closedBy?.ownerId ?? null,
    );
  }
  if (update.mergedAt !== undefined) {
    columns.push("merged_at = ?");
    values.push(update.mergedAt);
  }
  columns.push("updated_at = MAX(updated_at, ?)", "version = version + 1");
  values.push(update.updatedAt);
  try {
    sql
      .exec(
        "UPDATE issues SET " +
          columns.join(", ") +
          " WHERE number = ? RETURNING number",
        ...values,
        update.number,
      )
      .toArray();
  } catch (error) {
    // Said with the row and what was set: #349 on r24 (2026-12-16) threw here with no message, and
    // nothing said which write or why.
    throw new Error(
      `issue #${String(update.number)}: its update (${columns.join(", ")}) failed: ${errorText(error)}`,
      { cause: error },
    );
  }
  return unblocked;
}

/** The issue row alone (no labels, assignees or reactions): what ops decide from. */
function selectIssueRow(sql: SqlStorage, number: number): IssueRow | undefined {
  return sql
    .exec<IssueRow>(
      "SELECT " + ISSUE_COLUMNS + " FROM issues i WHERE i.number = ?",
      number,
    )
    .toArray()[0];
}

/** Each of `numbers`' title and author, in one read: what a list of them names. */
function selectHeadlines(
  sql: SqlStorage,
  numbers: readonly number[],
): Map<number, { readonly title: string; readonly author: Repo.Actor }> {
  if (numbers.length === 0) return new Map();
  return new Map(
    sql
      .exec<{
        number: number;
        title: string;
        authorId: number;
        authorOwnerId: number | null;
      }>(
        "SELECT number, title, author_id AS authorId, author_owner_id AS authorOwnerId FROM issues WHERE number IN (SELECT value FROM json_each(?))",
        JSON.stringify(numbers),
      )
      .toArray()
      .map((r) => [
        r.number,
        { title: r.title, author: actorOf(r.authorId, r.authorOwnerId) },
      ]),
  );
}

/** Which kind each of `numbers` that's here is, in one read, a row each. */
function selectKinds(
  sql: SqlStorage,
  numbers: readonly number[],
): ReadonlyMap<number, "issues" | "pulls"> {
  return new Map(
    sql
      .exec<{ number: number; isPull: number }>(
        "SELECT number, is_pull AS isPull FROM issues WHERE number IN (SELECT value FROM json_each(?))",
        JSON.stringify(numbers),
      )
      .toArray()
      .map((r) => [r.number, r.isPull === 1 ? "pulls" : "issues"] as const),
  );
}

/** Each of `numbers`' title and how it stands, in one read. */
function selectTitles(
  sql: SqlStorage,
  numbers: readonly number[],
): {
  readonly number: number;
  readonly title: string;
  readonly isPull: boolean;
  readonly state: "open" | "closed" | "merged";
  /** When it was merged, or else closed; null while it's open. */
  readonly closedAt: number | null;
  readonly authorId: number;
}[] {
  return sql
    .exec<{
      number: number;
      title: string;
      isPull: number;
      state: string;
      authorId: number;
      mergedAt: number | null;
      closedAt: number | null;
    }>(
      "SELECT number, title, is_pull AS isPull, state, author_id AS authorId, merged_at AS mergedAt, closed_at AS closedAt FROM issues WHERE number IN (SELECT value FROM json_each(?))",
      JSON.stringify(numbers),
    )
    .toArray()
    .map((r) => ({
      number: r.number,
      title: r.title,
      isPull: r.isPull === 1,
      state:
        r.mergedAt !== null ? "merged" : r.state === "open" ? "open" : "closed",
      closedAt: r.mergedAt ?? (r.state === "open" ? null : r.closedAt),
      authorId: r.authorId,
    }));
}

/** Of `numbers`, the pull requests merged since `since`: each one's description, what its author is here and who merged it, two rows each. */
function selectMergedBodies(
  sql: SqlStorage,
  numbers: readonly number[],
  since: number,
): {
  readonly number: number;
  readonly body: string;
  readonly relation: string;
  readonly mergedById: number | null;
}[] {
  return sql
    .exec<{
      number: number;
      body: string;
      relation: string;
      mergedById: number | null;
    }>(
      "SELECT i.number, i.body, i.author_relation AS relation, p.merged_by_id AS mergedById FROM issues AS i " +
        "LEFT JOIN pulls AS p ON p.number = i.number " +
        "WHERE i.number IN (SELECT value FROM json_each(?)) AND i.is_pull = 1 AND i.merged_at > ?",
      JSON.stringify(numbers),
      since,
    )
    .toArray();
}

/**
 * What landed for issue `number` since `since`: the pull requests here that name it and merged since, and the
 * commits on the default branch that name it or closed it. At most `look` of each are looked at, by the indexes
 * issue_events_xref, _referenced and _closed_by, whose expressions these repeat. `pull` is the one to name of those
 * pull requests: the one that closed the issue, or else the first merged, since the last is often a small mend
 * (githost#1133).
 */
function selectLanded(
  sql: SqlStorage,
  repoId: number,
  number: number,
  since: number,
  look: number,
): {
  readonly pulls: number;
  readonly commits: number;
  readonly more: boolean;
  readonly pull?: { readonly number: number; readonly title: string };
} {
  type Count = { readonly n: number; readonly looked: number };
  // It may have been closed, and opened again, more than once: the newest pull request that did is the highest number.
  const closed = sql
    .exec<Count & { readonly pull: number | null }>(
      "SELECT coalesce(sum(at >= ?1), 0) AS n, count(*) AS looked, max(CASE WHEN at >= ?1 THEN pull END) AS pull " +
        "FROM (SELECT at, json_extract(data, '$.pull') AS pull FROM issue_events " +
        "INDEXED BY issue_events_closed_by WHERE event = 'closed' AND number = ?2 " +
        "AND json_extract(data, '$.commitOid') IS NOT NULL LIMIT 10)",
      since,
      number,
    )
    .one();
  // SQLite takes the columns beside a lone min() from the row that has it.
  const pulls = sql
    .exec<
      Count & {
        readonly first: number | null;
        readonly pull: number | null;
        readonly title: string | null;
      }
    >(
      "SELECT count(DISTINCT p.number) AS n, count(*) AS looked, " +
        "min(CASE WHEN p.number = ? THEN 0 ELSE p.merged_at END) AS first, p.number AS pull, p.title FROM (" +
        "SELECT json_extract(data, '$.sourceNumber') AS source FROM issue_events INDEXED BY issue_events_xref " +
        "WHERE event = 'cross-referenced' AND number = ? AND json_extract(data, '$.sourceRepoId') = ? LIMIT ?" +
        ") x LEFT JOIN issues p ON p.number = x.source AND p.is_pull = 1 AND p.merged_at >= ?",
      closed.pull,
      number,
      repoId,
      look,
      since,
    )
    .one();
  const named = sql
    .exec<Count>(
      "SELECT coalesce(sum(at >= ?), 0) AS n, count(*) AS looked FROM (SELECT at FROM issue_events " +
        "INDEXED BY issue_events_referenced WHERE event = 'referenced' AND number = ? LIMIT ?)",
      since,
      number,
      look,
    )
    .one();
  return {
    pulls: pulls.n,
    commits: named.n + closed.n,
    more: pulls.looked === look || named.looked === look,
    ...(pulls.pull === null || pulls.title === null
      ? {}
      : { pull: { number: pulls.pull, title: pulls.title } }),
  };
}

/** The whole issue: its row, labels, assignees, milestone and reactions. */
function selectIssue(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Issues.Val | undefined {
  const row = selectIssueRow(sql, number);
  return row === undefined ? undefined : fromIssueRow(sql, repoId, row);
}

/** A parent in another repository, as ISSUE_COLUMNS reads it. */
function elsewhereOf(json: string | null): Issues.Elsewhere | null {
  if (json === null) return null;
  const [repoId, number] = JSON.parse(json) as [number, number];
  return { repoId, number };
}

function fromIssueRow(
  sql: SqlStorage,
  repoId: number,
  row: IssueRow,
): Issues.Val {
  const milestone =
    row.milestone === null
      ? undefined
      : selectMilestone(sql, repoId, row.milestone);
  return {
    repoId,
    number: row.number,
    title: row.title,
    body: row.body,
    author:
      outsiderOf(row.authorOutside) ??
      actorOf(row.authorId, row.authorOwnerId, row.authorVia, row.authorViaApp),
    ...editedField(row),
    isPull: row.isPull !== 0,
    authorRelation: oneOf(RELATIONS, row.authorRelation, "none"),
    state: oneOf(STATES, row.state, "open"),
    stateReason: orNull(STATE_REASONS, row.stateReason),
    locked: row.locked !== 0,
    lockReason: orNull(LOCK_REASONS, row.lockReason),
    labels: selectIssueLabels(sql, repoId, row.number),
    assignees: selectAssignees(sql, row.number),
    milestone: milestone ?? null,
    comments: row.comments,
    reactions: selectReactionCounts(sql, "issue", row.number),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    closedAt: row.closedAt,
    closedBy:
      row.closedById === null
        ? null
        : (outsiderOf(row.closedByOutside) ??
          actorOf(row.closedById, row.closedByOwnerId)),
    mergedAt: row.mergedAt,
    parent: row.parent,
    parentElsewhere: elsewhereOf(row.parentElsewhere),
    subIssues: { total: row.subTotal, completed: row.subClosed },
    dependencies: {
      blockedBy: row.blockedByOpen,
      blocking: row.blockingOpen,
      totalBlockedBy: row.blockedByTotal,
      totalBlocking: row.blockingTotal,
    },
    // A type no longer held (deleted from the organization) names nothing.
    type:
      row.typeId === null ? null : (selectHeldType(sql, row.typeId) ?? null),
    version: String(row.version),
  };
}

// ---- issue types ----

type HeldTypeRow = {
  readonly typeId: number;
  readonly name: string;
  readonly description: string | null;
  readonly color: string | null;
  readonly isEnabled: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const HELD_TYPE_COLUMNS =
  "type_id AS typeId, name, description, color, is_enabled AS isEnabled, created_at AS createdAt, updated_at AS updatedAt";

const fromHeldType = (r: HeldTypeRow): Issues.TypeVal => ({
  ...r,
  isEnabled: r.isEnabled !== 0,
});

/** When the owner's issue types were last read here; undefined for never. */
function selectTypesReadAt(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ at: number }>("SELECT at FROM issue_types_read WHERE only = 1")
    .toArray()[0]?.at;
}

/** Whether any issue here carries a type: whether the held list names anything. */
function anyTyped(sql: SqlStorage): boolean {
  return (
    sql.exec("SELECT 1 FROM issues WHERE type_id IS NOT NULL LIMIT 1").toArray()
      .length > 0
  );
}

/** The owner's issue types as just read (at most 25): held in place of what was. */
function holdTypes(
  sql: SqlStorage,
  types: readonly Issues.TypeVal[],
  now: number,
): void {
  sql.exec("DELETE FROM issue_types_held");
  for (const t of types)
    sql.exec(
      "INSERT INTO issue_types_held (type_id, name, description, color, is_enabled, created_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
      t.typeId,
      t.name,
      t.description,
      t.color,
      t.isEnabled ? 1 : 0,
      t.createdAt,
      t.updatedAt,
    );
  sql.exec(
    "INSERT INTO issue_types_read (only, at) VALUES (1, ?) ON CONFLICT (only) DO UPDATE SET at = excluded.at",
    now,
  );
}

/** The held type `which` names: its id, or its name in any case. */
function selectHeldType(
  sql: SqlStorage,
  which: number | string,
): Issues.TypeVal | undefined {
  const r = sql
    .exec<HeldTypeRow>(
      "SELECT " +
        HELD_TYPE_COLUMNS +
        " FROM issue_types_held WHERE " +
        (typeof which === "number" ? "type_id = ?" : "name = ? COLLATE NOCASE"),
      which,
    )
    .toArray()[0];
  return r === undefined ? undefined : fromHeldType(r);
}

/** The held types that can be set (enabled), oldest first: the issue page's picker. */
function selectHeldTypes(sql: SqlStorage): Issues.TypeVal[] {
  return sql
    .exec<HeldTypeRow>(
      "SELECT " +
        HELD_TYPE_COLUMNS +
        " FROM issue_types_held WHERE is_enabled = 1 ORDER BY type_id",
    )
    .toArray()
    .map(fromHeldType);
}

/** Set an issue's type (null: none). Leaves version and updated_at to the caller's update. */
function setType(sql: SqlStorage, number: number, typeId: number | null): void {
  sql
    .exec(
      "UPDATE issues SET type_id = ? WHERE number = ? RETURNING number",
      typeId,
      number,
    )
    .toArray();
}

// ---- sub-issues ----

/**
 * `number`'s parent, sub-issues (at most MAX_SUB_ISSUES) and dependencies, as links show them; those
 * in other repositories by their keys alone.
 */
function selectFamily(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Issues.Family {
  const parents = sql
    .exec<{
      readonly number: number;
      readonly title: string;
      readonly state: string;
      readonly stateReason: string | null;
    }>(
      "SELECT p.number, p.title, p.state, p.state_reason AS stateReason " +
        "FROM issues c JOIN issues p ON p.number = c.parent WHERE c.number = ?",
      number,
    )
    .toArray();
  const subs = sql
    .exec<{
      readonly repoId: number | null;
      readonly number: number;
      readonly title: string;
      readonly state: string;
      readonly stateReason: string | null;
      readonly position: number;
    }>(
      "SELECT NULL AS repoId, number, title, state, state_reason AS stateReason, sub_position AS position " +
        "FROM issues WHERE parent = ?1 UNION ALL " +
        "SELECT repo_id, number, '', '', NULL, position FROM sub_issues_elsewhere WHERE parent = ?1",
      number,
    )
    .toArray()
    .sort(bySubPosition);
  const head = (r: (typeof parents)[number]): Issues.Head => ({
    number: r.number,
    title: r.title,
    state: oneOf(STATES, r.state, "open"),
    stateReason: orNull(STATE_REASONS, r.stateReason),
  });
  const [parent] = parents;
  return {
    parent: parent === undefined ? null : head(parent),
    parentElsewhere: selectParentElsewhere(sql, number) ?? null,
    subIssues: subs.filter((r) => r.repoId === null).map(head),
    subIssueOrder: subs.map((r) => ({ repoId: r.repoId, number: r.number })),
    ...selectDependencies(sql, repoId, number),
  };
}

// ---- closing references (issues-closing.ts) ----

/** The issues among `numbers` here, no pull requests, in the order given. */
function selectHeads(
  sql: SqlStorage,
  numbers: readonly number[],
): Issues.Head[] {
  return sql
    .exec<{
      readonly number: number;
      readonly title: string;
      readonly state: string;
      readonly stateReason: string | null;
    }>(
      "SELECT i.number, i.title, i.state, i.state_reason AS stateReason " +
        "FROM json_each(?) n CROSS JOIN issues i ON i.number = n.value WHERE i.is_pull = 0 ORDER BY n.key",
      JSON.stringify(numbers),
    )
    .toArray()
    .map((r) => ({
      number: r.number,
      title: r.title,
      state: oneOf(STATES, r.state, "open"),
      stateReason: orNull(STATE_REASONS, r.stateReason),
    }));
}

/**
 * The pulls here into `base` among the latest `limit` references to issue `number`, the latest
 * first, each with its description: a seek on issue_events_xref, whose expressions this repeats.
 */
function selectNamingPulls(
  sql: SqlStorage,
  repoId: number,
  number: number,
  base: string,
  limit: number,
): (Issues.ClosingPull & {
  readonly body: string;
  /** How its author stood as they wrote it. */
  readonly relation: string;
})[] {
  return sql
    .exec<{
      readonly number: number;
      readonly title: string;
      readonly state: string;
      readonly mergedAt: number | null;
      readonly draft: number;
      readonly authorId: number;
      readonly authorOwnerId: number | null;
      readonly relation: string;
      readonly body: string;
    }>(
      "SELECT p.number, p.title, p.state, p.merged_at AS mergedAt, d.draft, p.author_id AS authorId, p.author_owner_id AS authorOwnerId, p.author_relation AS relation, p.body " +
        "FROM (SELECT event_id, json_extract(data, '$.sourceNumber') AS source FROM issue_events " +
        "WHERE event = 'cross-referenced' AND number = ? AND json_extract(data, '$.sourceRepoId') = ? " +
        "ORDER BY event_id DESC LIMIT ?) e " +
        "CROSS JOIN issues p ON p.number = e.source CROSS JOIN pulls d ON d.number = p.number " +
        "WHERE p.is_pull = 1 AND d.base_ref = ? ORDER BY e.event_id DESC",
      number,
      repoId,
      limit,
      base,
    )
    .toArray()
    .map((r) => ({
      number: r.number,
      title: r.title,
      state: oneOf(STATES, r.state, "open"),
      merged: r.mergedAt !== null,
      draft: r.draft !== 0,
      author: actorOf(r.authorId, r.authorOwnerId),
      relation: r.relation,
      body: r.body,
    }));
}

// ---- dependencies ----

/** An issue a close counted down, as the count's update returns it. */
type CountedRow = {
  readonly number: number;
  readonly blockedByOpen: number;
  readonly state: string;
};

/**
 * Before issue `number` becomes `state`: the open counts at the other end of each of its links, at
 * most MAX_DEPENDENCIES each way. Nothing when the state stays. Returns the open issues a close left
 * with nothing open blocking them, lowest first, read from the same update (no more rows): those
 * whose last blocker this was. An issue elsewhere still blocking one counts in its blocked_by_open
 * too, so it isn't returned; one elsewhere closing is issues-deps-away.ts's and not this.
 */
function countState(
  sql: SqlStorage,
  number: number,
  state: Issues.State,
): readonly number[] {
  const delta = state === "closed" ? -1 : 1;
  const where =
    "AND EXISTS (SELECT 1 FROM issues s WHERE s.number = ?2 AND s.state <> ?3)";
  const changes = where + " RETURNING number";
  const counted = sql
    .exec<CountedRow>(
      "UPDATE issues SET blocked_by_open = blocked_by_open + ?1 WHERE number IN " +
        "(SELECT blocked FROM issue_dependencies WHERE blocking = ?2) " +
        where +
        " RETURNING number, blocked_by_open AS blockedByOpen, state",
      delta,
      number,
      state,
    )
    .toArray();
  sql
    .exec(
      "UPDATE issues SET blocking_open = blocking_open + ?1 WHERE number IN " +
        "(SELECT blocking FROM issue_dependencies WHERE blocked = ?2) " +
        changes,
      delta,
      number,
      state,
    )
    .toArray();
  if (state !== "closed") return [];
  return counted
    .filter((r) => r.blockedByOpen === 0 && r.state === "open")
    .map((r) => r.number)
    .sort((a, b) => a - b);
}

/** Count a link from `blocking` to `blocked` in (1) or out (-1), on both rows. */
function countLink(
  sql: SqlStorage,
  blocked: number,
  blocking: number,
  delta: 1 | -1,
): void {
  const open =
    "(SELECT COUNT(*) FROM issues o WHERE o.number = ?3 AND o.state = 'open')";
  sql
    .exec(
      "UPDATE issues SET blocked_by_total = blocked_by_total + ?1, " +
        "blocked_by_open = blocked_by_open + ?1 * " +
        open +
        " WHERE number = ?2 RETURNING number",
      delta,
      blocked,
      blocking,
    )
    .toArray();
  sql
    .exec(
      "UPDATE issues SET blocking_total = blocking_total + ?1, " +
        "blocking_open = blocking_open + ?1 * " +
        open +
        " WHERE number = ?2 RETURNING number",
      delta,
      blocking,
      blocked,
    )
    .toArray();
}

function hasDependency(
  sql: SqlStorage,
  blocked: number,
  blocking: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_dependencies WHERE blocked = ? AND blocking = ?",
        blocked,
        blocking,
      )
      .toArray().length > 0
  );
}

/**
 * Whether `from` blocks `to`, directly or through other issues: so `to` blocking `from` would make a
 * loop. One query, which follows what each issue blocks, breadth first, until it has reached `most`
 * issues; past them it answers "unknown", so the rows it reads can't grow with the repository.
 */
function blocksThrough(
  sql: SqlStorage,
  from: number,
  to: number,
  most: number,
): "yes" | "no" | "unknown" {
  const rows = sql
    .exec<{ n: number }>(
      "WITH RECURSIVE reach(n) AS (SELECT ? UNION SELECT d.blocked FROM issue_dependencies d " +
        "JOIN reach ON d.blocking = reach.n LIMIT ?) SELECT n FROM reach",
      from,
      most + 1,
    )
    .toArray();
  if (rows.some((r) => r.n === to)) return "yes";
  return rows.length > most ? "unknown" : "no";
}

/** Link them, counted on both. The caller has checked it isn't there. */
function insertDependency(
  sql: SqlStorage,
  blocked: number,
  blocking: number,
  now: number,
): void {
  sql
    .exec(
      "INSERT INTO issue_dependencies (blocked, blocking, added_at) VALUES (?, ?, ?) RETURNING blocked",
      blocked,
      blocking,
      now,
    )
    .toArray();
  countLink(sql, blocked, blocking, 1);
}

// ---- dependencies with another repository's issues ----

/** One end of a dependency across repositories, as this repository keeps it. */
interface DependencyAway {
  readonly number: number;
  readonly side: "blocked_by" | "blocking";
  readonly repoId: number;
  readonly other: number;
  readonly open: boolean;
  readonly otherOwner: boolean;
  readonly addedAt: number;
}

type DependencyAwayRow = {
  readonly number: number;
  readonly side: string;
  readonly repoId: number;
  readonly other: number;
  readonly open: number;
  readonly otherOwner: number;
  readonly addedAt: number;
};

const AWAY_COLUMNS =
  "number, side, repo_id AS repoId, other, open, other_owner AS otherOwner, added_at AS addedAt";

function fromAwayRow(r: DependencyAwayRow): DependencyAway {
  return {
    number: r.number,
    side: r.side === "blocking" ? "blocking" : "blocked_by",
    repoId: r.repoId,
    other: r.other,
    open: r.open !== 0,
    otherOwner: r.otherOwner !== 0,
    addedAt: r.addedAt,
  };
}

/** `number`'s ends on `side` with issues elsewhere, the latest linked first: at most MAX_DEPENDENCIES. */
function selectDependenciesAway(
  sql: SqlStorage,
  number: number,
  side?: "blocked_by" | "blocking",
): DependencyAway[] {
  return sql
    .exec<DependencyAwayRow>(
      "SELECT " +
        AWAY_COLUMNS +
        " FROM issue_dependencies_elsewhere WHERE number = ?1 AND (?2 IS NULL OR side = ?2)",
      number,
      side ?? null,
    )
    .toArray()
    .map(fromAwayRow)
    .sort((a, b) =>
      a.addedAt !== b.addedAt
        ? b.addedAt - a.addedAt
        : a.repoId !== b.repoId
          ? b.repoId - a.repoId
          : b.other - a.other,
    );
}

/** The one end `number` keeps on `side` with `other` of `repoId`, if it keeps it. */
function selectDependencyAway(
  sql: SqlStorage,
  number: number,
  side: "blocked_by" | "blocking",
  other: Issues.Elsewhere,
): DependencyAway | undefined {
  return sql
    .exec<DependencyAwayRow>(
      "SELECT " +
        AWAY_COLUMNS +
        " FROM issue_dependencies_elsewhere WHERE number = ? AND side = ? AND repo_id = ? AND other = ?",
      number,
      side,
      other.repoId,
      other.number,
    )
    .toArray()
    .map(fromAwayRow)[0];
}

/** The counts `side` moves on `number`, by `total` links of which `open` are open. */
function countAway(
  sql: SqlStorage,
  number: number,
  side: "blocked_by" | "blocking",
  total: number,
  open: number,
): void {
  const [t, o] =
    side === "blocked_by"
      ? ["blocked_by_total", "blocked_by_open"]
      : ["blocking_total", "blocking_open"];
  sql
    .exec(
      "UPDATE issues SET " +
        t +
        " = " +
        t +
        " + ?, " +
        o +
        " = " +
        o +
        " + ? WHERE number = ? RETURNING number",
      total,
      open,
      number,
    )
    .toArray();
}

/** Keep an end with an issue elsewhere, counted on `number`. The caller has checked it isn't there. */
function insertDependencyAway(sql: SqlStorage, d: DependencyAway): void {
  sql
    .exec(
      "INSERT INTO issue_dependencies_elsewhere (number, side, repo_id, other, open, other_owner, added_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING number",
      d.number,
      d.side,
      d.repoId,
      d.other,
      d.open ? 1 : 0,
      d.otherOwner ? 1 : 0,
      d.addedAt,
    )
    .toArray();
  countAway(sql, d.number, d.side, 1, d.open ? 1 : 0);
}

/** Drop an end with an issue elsewhere, uncounted: what it was, or undefined when it wasn't kept. */
function deleteDependencyAway(
  sql: SqlStorage,
  number: number,
  side: "blocked_by" | "blocking",
  other: Issues.Elsewhere,
): DependencyAway | undefined {
  const had = selectDependencyAway(sql, number, side, other);
  if (had === undefined) return undefined;
  sql
    .exec(
      "DELETE FROM issue_dependencies_elsewhere WHERE number = ? AND side = ? AND repo_id = ? AND other = ? RETURNING number",
      number,
      side,
      other.repoId,
      other.number,
    )
    .toArray();
  countAway(sql, number, side, -1, had.open ? -1 : 0);
  return had;
}

/** The other issue's state, as its repository says it: the end's `open`, and the count with it. */
function setDependencyAwayOpen(
  sql: SqlStorage,
  number: number,
  side: "blocked_by" | "blocking",
  other: Issues.Elsewhere,
  open: boolean,
): boolean {
  const had = selectDependencyAway(sql, number, side, other);
  if (had === undefined) return false;
  if (had.open === open) return true;
  sql
    .exec(
      "UPDATE issue_dependencies_elsewhere SET open = ? WHERE number = ? AND side = ? AND repo_id = ? AND other = ? RETURNING number",
      open ? 1 : 0,
      number,
      side,
      other.repoId,
      other.number,
    )
    .toArray();
  countAway(sql, number, side, 0, open ? 1 : -1);
  return true;
}

/**
 * An issue's standing among its dependencies, as search keeps it: blocked while it and an issue that
 * blocks it are open, as the lists mark it, and blocking while it and one it blocks are.
 */
function blocksOf(
  row: Pick<IssueRow, "state" | "blockedByOpen" | "blockingOpen">,
): { readonly blocked: boolean; readonly blocking: boolean } {
  const open = row.state === "open";
  return {
    blocked: open && row.blockedByOpen > 0,
    blocking: open && row.blockingOpen > 0,
  };
}

/** How the issues here that `number` blocks or is blocked by stand: at most MAX_DEPENDENCIES each way. */
function selectBlocksAround(
  sql: SqlStorage,
  number: number,
): {
  readonly number: number;
  readonly blocked: boolean;
  readonly blocking: boolean;
}[] {
  const side = (own: string, other: string): string =>
    `SELECT i.number, i.state, i.blocked_by_open AS blockedByOpen, i.blocking_open AS blockingOpen ` +
    `FROM issue_dependencies d CROSS JOIN issues i ON i.number = d.${other} WHERE d.${own} = ?1`;
  return sql
    .exec<
      Pick<IssueRow, "number" | "state" | "blockedByOpen" | "blockingOpen">
    >(
      `${side("blocking", "blocked")} UNION ALL ${side("blocked", "blocking")}`,
      number,
    )
    .toArray()
    .map((row) => ({ number: row.number, ...blocksOf(row) }));
}

/** Whether `number` keeps any end with an issue elsewhere: one seek, for a close or reopen to tell them. */
function hasDependenciesAway(sql: SqlStorage, number: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_dependencies_elsewhere WHERE number = ? LIMIT 1",
        number,
      )
      .toArray().length > 0
  );
}

/** At most `limit` ends with another owner's issues, for a repository turned private to drop. */
function selectOtherOwnersAway(
  sql: SqlStorage,
  limit: number,
): DependencyAway[] {
  return sql
    .exec<DependencyAwayRow>(
      "SELECT " +
        AWAY_COLUMNS +
        " FROM issue_dependencies_elsewhere WHERE other_owner = 1 LIMIT ?",
      limit,
    )
    .toArray()
    .map(fromAwayRow);
}

/**
 * Before issue `number` becomes `state`: when it has dependencies and the state changes,
 * issues/dep-state enqueued, which tells the ends elsewhere and the owner's search
 * (issues-deps-away.ts). A seek in each index otherwise.
 */
function stateTold(
  sql: SqlStorage,
  number: number,
  state: Issues.State,
  now: number | undefined,
): void {
  const changes = sql
    .exec(
      "SELECT 1 FROM issues i WHERE i.number = ?1 AND i.state <> ?2 AND (EXISTS " +
        "(SELECT 1 FROM issue_dependencies_elsewhere e WHERE e.number = ?1) OR EXISTS " +
        "(SELECT 1 FROM issue_dependencies d WHERE d.blocked = ?1) OR EXISTS " +
        "(SELECT 1 FROM issue_dependencies d WHERE d.blocking = ?1))",
      number,
      state,
    )
    .toArray();
  if (changes.length === 0) return;
  QueueSql.enqueue(
    sql,
    { type: "issues/dep-state", number },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now ?? Date.now() },
  );
}

/** Unlink them, counted on both. The caller has checked it's there. */
function deleteDependency(
  sql: SqlStorage,
  blocked: number,
  blocking: number,
): void {
  sql
    .exec(
      "DELETE FROM issue_dependencies WHERE blocked = ? AND blocking = ? RETURNING blocked",
      blocked,
      blocking,
    )
    .toArray();
  countLink(sql, blocked, blocking, -1);
}

/** The numbers of the issues `number` blocks, lowest first: at most MAX_DEPENDENCIES. */
function selectBlockedNumbers(sql: SqlStorage, number: number): number[] {
  return sql
    .exec<{ readonly blocked: number }>(
      "SELECT blocked FROM issue_dependencies WHERE blocking = ?",
      number,
    )
    .toArray()
    .map((r) => r.blocked)
    .sort((a, b) => a - b);
}

/** What blocks `number` and what it blocks, the latest linked first: at most MAX_DEPENDENCIES each. */
function selectDependencies(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Issues.Dependencies {
  const side = (own: string, other: string): Issues.Dependency[] =>
    sql
      .exec<{
        readonly number: number;
        readonly title: string;
        readonly state: string;
        readonly stateReason: string | null;
        readonly createdAt: number;
        readonly addedAt: number;
      }>(
        "SELECT i.number, i.title, i.state, i.state_reason AS stateReason, " +
          "i.created_at AS createdAt, d.added_at AS addedAt " +
          "FROM issue_dependencies d JOIN issues i ON i.number = d." +
          other +
          " WHERE d." +
          own +
          " = ? ORDER BY d.added_at DESC, i.number DESC",
        number,
      )
      .toArray()
      .map((r) => ({
        repoId,
        number: r.number,
        title: r.title,
        state: oneOf(STATES, r.state, "open"),
        stateReason: orNull(STATE_REASONS, r.stateReason),
        createdAt: r.createdAt,
        addedAt: r.addedAt,
      }));
  const away = (s: "blocked_by" | "blocking"): Issues.DependencyElsewhere[] =>
    selectDependenciesAway(sql, number, s).map((d) => ({
      repoId: d.repoId,
      number: d.other,
      addedAt: d.addedAt,
    }));
  return {
    blockedBy: side("blocked", "blocking"),
    blocking: side("blocking", "blocked"),
    away: { blockedBy: away("blocked_by"), blocking: away("blocking") },
  };
}

/**
 * A page of the issues that block `number` (`blocked_by`) or that it blocks (`blocking`), whole, the
 * latest linked first.
 */
function selectDependencyIssues(
  sql: SqlStorage,
  repoId: number,
  number: number,
  side: "blocked_by" | "blocking",
  limit: number,
  skip: number,
): Issues.Val[] {
  const [own, other] =
    side === "blocked_by" ? ["blocked", "blocking"] : ["blocking", "blocked"];
  return sql
    .exec<IssueRow>(
      "SELECT " +
        ISSUE_COLUMNS +
        " FROM issue_dependencies d JOIN issues i ON i.number = d." +
        other +
        " WHERE d." +
        own +
        " = ? ORDER BY d.added_at DESC, i.number DESC LIMIT ? OFFSET ?",
      number,
      limit,
      skip,
    )
    .toArray()
    .map((row) => fromIssueRow(sql, repoId, row));
}

/**
 * `parent`'s sub-issues in their order, here and in other repositories (migrations/issue-links): at
 * most Issues.MAX_SUB_ISSUES, one list.
 */
function selectSubKeys(sql: SqlStorage, parent: number): Issues.SubIssueKey[] {
  return sql
    .exec<{
      readonly repoId: number | null;
      readonly number: number;
      readonly position: number;
    }>(
      "SELECT NULL AS repoId, number, sub_position AS position FROM issues WHERE parent = ?1 " +
        "UNION ALL SELECT repo_id, number, position FROM sub_issues_elsewhere WHERE parent = ?1",
      parent,
    )
    .toArray()
    .sort(bySubPosition)
    .map((r) => ({ repoId: r.repoId, number: r.number }));
}

/**
 * One list of sub-issues, here and elsewhere, in their order: by position, those here first, then by
 * repository and number. In memory, not SQL's ORDER BY: no one index orders a UNION ALL of two tables,
 * and a parent has at most Issues.MAX_SUB_ISSUES (the wiki's What-githost-may-cost, rule 4).
 */
function bySubPosition(
  a: {
    readonly repoId: number | null;
    readonly number: number;
    readonly position: number;
  },
  b: {
    readonly repoId: number | null;
    readonly number: number;
    readonly position: number;
  },
): number {
  if (a.position !== b.position) return a.position - b.position;
  const repo = (a.repoId ?? -1) - (b.repoId ?? -1);
  return repo !== 0 ? repo : a.number - b.number;
}

/** Whether two sub-issue keys name the same issue. */
function sameKey(a: Issues.SubIssueKey, b: Issues.SubIssueKey): boolean {
  return a.repoId === b.repoId && a.number === b.number;
}

/** These of this repository's issues, whole, by number: at most Issues.MAX_SUB_ISSUES. */
function selectIssuesByNumber(
  sql: SqlStorage,
  repoId: number,
  numbers: readonly number[],
): Map<number, Issues.Val> {
  if (numbers.length === 0) return new Map();
  return new Map(
    sql
      .exec<IssueRow>(
        "SELECT " +
          ISSUE_COLUMNS +
          " FROM issues i WHERE i.number IN (SELECT value FROM json_each(?))",
        JSON.stringify(numbers),
      )
      .toArray()
      .map((row) => [row.number, fromIssueRow(sql, repoId, row)]),
  );
}

/** `number`'s parent in another repository, if its end names one. */
function selectParentElsewhere(
  sql: SqlStorage,
  number: number,
): Issues.Elsewhere | undefined {
  const [row] = sql
    .exec<{ readonly repoId: number; readonly number: number }>(
      "SELECT repo_id AS repoId, parent AS number FROM issue_parents_elsewhere WHERE number = ?",
      number,
    )
    .toArray();
  return row === undefined
    ? undefined
    : { repoId: row.repoId, number: row.number };
}

/** `number`'s end of a link to a parent in another repository: set, or (null) dropped. */
function setParentElsewhere(
  sql: SqlStorage,
  number: number,
  parent: Issues.Elsewhere | null,
  now: Repo.Millis,
): void {
  if (parent === null) {
    sql
      .exec(
        "DELETE FROM issue_parents_elsewhere WHERE number = ? RETURNING number",
        number,
      )
      .toArray();
    return;
  }
  sql
    .exec(
      "INSERT INTO issue_parents_elsewhere (number, repo_id, parent, added_at) VALUES (?1, ?2, ?3, ?4) " +
        "ON CONFLICT (number) DO UPDATE SET repo_id = ?2, parent = ?3, added_at = ?4 RETURNING number",
      number,
      parent.repoId,
      parent.number,
      now,
    )
    .toArray();
}

/** Whether `parent`'s end lists `sub`, in another repository, as one of its sub-issues. */
function hasSubElsewhere(
  sql: SqlStorage,
  parent: number,
  sub: Issues.Elsewhere,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM sub_issues_elsewhere WHERE parent = ? AND repo_id = ? AND number = ?",
        parent,
        sub.repoId,
        sub.number,
      )
      .toArray().length > 0
  );
}

/** `parent`'s end of a link to `sub` in another repository: added at `position`. */
function insertSubElsewhere(
  sql: SqlStorage,
  parent: number,
  sub: Issues.Elsewhere,
  position: number,
  now: Repo.Millis,
): void {
  sql
    .exec(
      "INSERT INTO sub_issues_elsewhere (parent, repo_id, number, position, added_at) " +
        "VALUES (?, ?, ?, ?, ?) RETURNING parent",
      parent,
      sub.repoId,
      sub.number,
      position,
      now,
    )
    .toArray();
}

/** `parent`'s end of a link to `sub` in another repository, dropped: whether it had one. */
function deleteSubElsewhere(
  sql: SqlStorage,
  parent: number,
  sub: Issues.Elsewhere,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM sub_issues_elsewhere WHERE parent = ? AND repo_id = ? AND number = ? RETURNING parent",
        parent,
        sub.repoId,
        sub.number,
      )
      .toArray().length > 0
  );
}

/**
 * Whether the chain of parents above `number` (itself included) crosses into another repository: the
 * top of its chain here has a parent elsewhere. A chain crosses at most once (issues-subs.ts).
 */
function crossesAbove(sql: SqlStorage, number: number): boolean {
  const chain = selectAncestry(sql, number, Issues.MAX_SUB_DEPTH + 1);
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_parents_elsewhere WHERE number IN (SELECT value FROM json_each(?)) LIMIT 1",
        JSON.stringify(chain),
      )
      .toArray().length > 0
  );
}

/**
 * What hangs from `number` here, walked no further than Issues.MAX_LOOP_WALK issues: how many levels
 * (itself included), and whether it or any of them has a sub-issue in another repository. Undefined
 * when more than that many hang from it, so the walk's rows stay bounded.
 */
function selectBelow(
  sql: SqlStorage,
  number: number,
): { readonly depth: number; readonly crosses: boolean } | undefined {
  const rows = sql
    .exec<{ readonly number: number; readonly depth: number }>(
      "WITH RECURSIVE down(number, depth) AS (SELECT ?1, 1 UNION " +
        "SELECT i.number, down.depth + 1 FROM issues i JOIN down ON i.parent = down.number " +
        "WHERE down.depth < ?2 LIMIT ?3) SELECT number, depth FROM down",
      number,
      Issues.MAX_SUB_DEPTH + 1,
      Issues.MAX_LOOP_WALK + 1,
    )
    .toArray();
  if (rows.length > Issues.MAX_LOOP_WALK) return undefined;
  const crosses =
    sql
      .exec(
        "SELECT 1 FROM sub_issues_elsewhere WHERE parent IN (SELECT value FROM json_each(?)) LIMIT 1",
        JSON.stringify(rows.map((r) => r.number)),
      )
      .toArray().length > 0;
  return { depth: Math.max(...rows.map((r) => r.depth)), crosses };
}

/** Whether `number` or a sub-issue under it here has a sub-issue in another repository (bounded, as selectBelow). */
function crossesBelow(sql: SqlStorage, number: number): boolean {
  return selectBelow(sql, number)?.crosses ?? true;
}

/**
 * `number` and its parents up the chain, nearest first, at most `limit` of them: whether a parent
 * would make a loop, and how deep it sits.
 */
function selectAncestry(
  sql: SqlStorage,
  number: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly number: number }>(
      "WITH RECURSIVE up(number, depth) AS (SELECT ?, 0 UNION ALL " +
        "SELECT i.parent, up.depth + 1 FROM issues i JOIN up ON i.number = up.number " +
        "WHERE i.parent IS NOT NULL AND up.depth + 1 < ?) SELECT number FROM up ORDER BY depth",
      number,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * How many levels hang from `number`, itself included (1 for an issue with no sub-issues), counted
 * no further than `limit`: what it would add below a new parent.
 */
function selectSubDepth(
  sql: SqlStorage,
  number: number,
  limit: number,
): number {
  return (
    sql
      .exec<{ readonly depth: number | null }>(
        "WITH RECURSIVE down(number, depth) AS (SELECT ?, 1 UNION " +
          "SELECT i.number, down.depth + 1 FROM issues i JOIN down ON i.parent = down.number " +
          "WHERE down.depth < ?) SELECT MAX(depth) AS depth FROM down",
        number,
        limit,
      )
      .toArray()[0]?.depth ?? 1
  );
}

/** Set `number`'s parent (null: none), at `position` among its new siblings. Leaves version and updated_at. */
function setParent(
  sql: SqlStorage,
  number: number,
  parent: number | null,
  position: number | null,
): void {
  // The parent it leaves and the one it joins count it, and count it closed if it is: read before
  // the row moves. Nothing when the parent stays.
  const counted = (delta: 1 | -1, which: string): void => {
    sql
      .exec(
        "UPDATE issues SET sub_total = sub_total + ?1, " +
          "sub_closed = sub_closed + (CASE WHEN s.state = 'closed' THEN ?1 ELSE 0 END) " +
          "FROM (SELECT parent AS was, state FROM issues WHERE number = ?2) s " +
          "WHERE issues.number = " +
          which +
          " AND s.was IS NOT ?3 RETURNING issues.number",
        delta,
        number,
        parent,
      )
      .toArray();
  };
  counted(-1, "s.was");
  if (parent !== null) counted(1, "?3");
  sql
    .exec(
      "UPDATE issues SET parent = ?, sub_position = ? WHERE number = ? RETURNING number",
      parent,
      position,
      number,
    )
    .toArray();
}

/**
 * Number `parent`'s sub-issues 1, 2, … in the order given: every one of them, here and elsewhere, at
 * most MAX_SUB_ISSUES.
 */
function orderSubKeys(
  sql: SqlStorage,
  parent: number,
  keys: readonly Issues.SubIssueKey[],
): void {
  const order = JSON.stringify(keys.map((k) => [k.repoId, k.number]));
  sql
    .exec(
      "UPDATE issues SET sub_position = (SELECT CAST(j.key AS INTEGER) + 1 FROM json_each(?) j " +
        "WHERE json_extract(j.value, '$[0]') IS NULL AND json_extract(j.value, '$[1]') = issues.number) " +
        "WHERE parent = ? RETURNING number",
      order,
      parent,
    )
    .toArray();
  sql
    .exec(
      "UPDATE sub_issues_elsewhere SET position = (SELECT CAST(j.key AS INTEGER) + 1 FROM json_each(?1) j " +
        "WHERE json_extract(j.value, '$[0]') = sub_issues_elsewhere.repo_id " +
        "AND json_extract(j.value, '$[1]') = sub_issues_elsewhere.number) " +
        "WHERE parent = ?2 AND EXISTS (SELECT 1 FROM json_each(?1) j " +
        "WHERE json_extract(j.value, '$[0]') = sub_issues_elsewhere.repo_id " +
        "AND json_extract(j.value, '$[1]') = sub_issues_elsewhere.number) RETURNING parent",
      order,
      parent,
    )
    .toArray();
}

/** Bump an issue's version and updated_at, as a change to its sub-issues or parent does. */
function touchIssue(sql: SqlStorage, number: number, now: Repo.Millis): void {
  sql
    .exec(
      "UPDATE issues SET updated_at = MAX(updated_at, ?), version = version + 1 WHERE number = ? RETURNING number",
      now,
      number,
    )
    .toArray();
}

/** A kind the caller may not read, left out of a read that answers both (canEither). */
type Withheld = readonly ("issues" | "pulls")[];

/** The condition that leaves `withheld` out, for `isPull`, an expression that's 1 for a pull request. */
const notWithheld = (withheld: Withheld, isPull: string): string =>
  withheld
    .map((kind) => " AND " + isPull + (kind === "pulls" ? " = 0" : " = 1"))
    .join("");

/** The newest `limit` open issues and pull requests, by their titles, without what's `withheld`. */
function selectOpenTitles(
  sql: SqlStorage,
  limit: number,
  withheld: Withheld,
): { readonly number: number; readonly title: string; isPull: boolean }[] {
  return sql
    .exec<{ number: number; title: string; isPull: number }>(
      "SELECT number, title, is_pull AS isPull FROM issues WHERE state = 'open'" +
        notWithheld(withheld, "is_pull") +
        " ORDER BY number DESC LIMIT ?",
      limit,
    )
    .toArray()
    .map((r) => ({ ...r, isPull: r.isPull === 1 }));
}

/** One page of issues matching `query`, at most `limit`: which they are is issues-list-sql.ts's. */
function selectIssues(
  sql: SqlStorage,
  repoId: number,
  query: Issues.Query,
  now: number,
  limit: number,
  skip = 0,
): Issues.Listed {
  const { numbers, next, counts } = IssuesListSql.listIssues(
    sql,
    query,
    limit,
    skip,
    now,
  );
  const rows = new Map(
    sql
      .exec<IssueRow>(
        "SELECT " +
          ISSUE_COLUMNS +
          " FROM json_each(?) n CROSS JOIN issues i ON i.number = n.value",
        JSON.stringify(numbers),
      )
      .toArray()
      .map((row) => [row.number, row]),
  );
  const items = numbers.flatMap((number) => {
    const row = rows.get(number);
    return row === undefined ? [] : [fromIssueRow(sql, repoId, row)];
  });
  return {
    items,
    next,
    counts,
    quiet: ActedSql.selectQuiet(
      sql,
      items.flatMap((i) => i.assignees),
      now,
    ),
  };
}

/** Which of `numbers` exist here, and whether each is a pull request: body autolinks. */
function selectLinkFacts(
  sql: SqlStorage,
  numbers: readonly number[],
): Issues.LinkFacts {
  const wanted = [
    ...new Set(numbers.filter((n) => Number.isSafeInteger(n) && n > 0)),
  ].slice(0, Issues.MAX_LINK_NUMBERS);
  if (wanted.length === 0) return { issues: [] };
  return {
    issues: sql
      .exec<{ number: number; isPull: number }>(
        "SELECT number, is_pull AS isPull FROM issues WHERE number IN (SELECT value FROM json_each(?)) " +
          "ORDER BY number",
        JSON.stringify(wanted),
      )
      .toArray()
      .map((row) => ({ number: row.number, pull: row.isPull !== 0 })),
  };
}

/** The text of each of `numbers` that's an issue or pull request here. */
function selectTexts(
  sql: SqlStorage,
  numbers: readonly number[],
): {
  readonly number: number;
  readonly isPull: number;
  readonly body: string;
}[] {
  return sql
    .exec<{ number: number; isPull: number; body: string }>(
      "SELECT number, is_pull AS isPull, body FROM issues WHERE number IN (SELECT value FROM json_each(?)) ORDER BY number",
      JSON.stringify(numbers.slice(0, Issues.MAX_TEXTS)),
    )
    .toArray();
}

/**
 * How many open pulls the repository has: the repo header's count, and its Tenant row's. One row
 * the triggers keep (migration 0007), never a count over the issues.
 */
function countOpenPulls(sql: SqlStorage): number {
  return sql
    .exec<{ count: number }>("SELECT count FROM open_pulls WHERE one = 1")
    .one().count;
}

// ---- labels ----

/** A live label by name (case-insensitive). */
function selectLabelByName(
  sql: SqlStorage,
  repoId: number,
  name: string,
): Issues.LabelVal | undefined {
  const row = sql
    .exec<LabelRow>(
      "SELECT " +
        LABEL_COLUMNS +
        " FROM labels l WHERE l.name = ? AND l.deleted_at IS NULL",
      name,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromLabelRow(repoId, row);
}

/** A label by id, live or tombstoned (a restore reads it); `deletedAt` says which. */
function selectLabelRow(
  sql: SqlStorage,
  labelId: number,
): LabelRow | undefined {
  return sql
    .exec<LabelRow>(
      "SELECT " + LABEL_COLUMNS + " FROM labels l WHERE l.label_id = ?",
      labelId,
    )
    .toArray()[0];
}

/**
 * One page of the repository's live labels, by name, or by when each was made (`created`: its id,
 * the order it was made in), either way up. The cursor is the last name, or the last id.
 */
function selectLabels(
  sql: SqlStorage,
  repoId: number,
  after: string | undefined,
  limit: number,
  skip = 0,
  order: LabelOrder = { sort: "name", direction: "asc" },
): Repo.Page<Issues.LabelVal> {
  const asc = order.direction === "asc";
  const byName = order.sort === "name";
  const key = byName ? "l.name" : "l.label_id";
  const from =
    after === undefined || after === ""
      ? ""
      : " AND " + key + (asc ? " > ?" : " < ?");
  const args: (string | number)[] =
    from === "" ? [] : [byName ? (after ?? "") : Number(after)];
  const rows = sql
    .exec<LabelRow>(
      "SELECT " +
        LABEL_COLUMNS +
        " FROM labels l WHERE l.deleted_at IS NULL" +
        from +
        " ORDER BY " +
        key +
        (asc ? "" : " DESC") +
        " LIMIT ? OFFSET ?",
      ...args,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page.map((row) => fromLabelRow(repoId, row)),
    next:
      rows.length > limit && last !== undefined
        ? byName
          ? last.name
          : String(last.labelId)
        : null,
  };
}

/** Deleted labels still kept, newest deleted first, through labels_deleted: `limit` and whether more. */
function selectDeletedLabels(
  sql: SqlStorage,
  repoId: number,
  limit: number,
): Issues.Restorable<Issues.LabelVal> {
  const rows = sql
    .exec<LabelRow>(
      "SELECT " +
        LABEL_COLUMNS +
        " FROM labels l WHERE l.deleted_at IS NOT NULL ORDER BY l.deleted_at DESC LIMIT ?",
      limit + 1,
    )
    .toArray();
  return {
    items: rows.slice(0, limit).map((row) => ({
      ...fromLabelRow(repoId, row),
      deletedAt: row.deletedAt ?? 0,
    })),
    more: rows.length > limit,
  };
}

/** Deleted milestones still kept, newest deleted first, through milestones_deleted. */
function selectDeletedMilestones(
  sql: SqlStorage,
  repoId: number,
  limit: number,
): Issues.Restorable<Issues.MilestoneVal> {
  const rows = sql
    .exec<MilestoneRow>(
      "SELECT " +
        MILESTONE_COLUMNS +
        " FROM milestones m WHERE m.deleted_at IS NOT NULL ORDER BY m.deleted_at DESC LIMIT ?",
      limit + 1,
    )
    .toArray();
  return {
    items: rows.slice(0, limit).map((row) => ({
      ...fromMilestoneRow(repoId, row),
      deletedAt: row.deletedAt ?? 0,
    })),
    more: rows.length > limit,
  };
}

/** The order a page of labels is read in. */
interface LabelOrder {
  readonly sort: "name" | "created";
  readonly direction: "asc" | "desc";
}

function insertLabel(
  sql: SqlStorage,
  repoId: number,
  label: Issues.LabelDef,
  now: number,
): Issues.LabelVal {
  const row = sql
    .exec<LabelRow>(
      "INSERT INTO labels (name, color, description, created_at) VALUES (?, ?, ?, ?) " +
        "RETURNING label_id AS labelId, name, color, description, is_default AS isDefault, deleted_at AS deletedAt",
      label.name,
      label.color,
      label.description,
      now,
    )
    .one();
  return fromLabelRow(repoId, row);
}

function updateLabel(
  sql: SqlStorage,
  repoId: number,
  label: Issues.LabelRef & Issues.LabelDef,
): Issues.LabelVal {
  const row = sql
    .exec<LabelRow>(
      "UPDATE labels SET name = ?, color = ?, description = ? WHERE label_id = ? " +
        "RETURNING label_id AS labelId, name, color, description, is_default AS isDefault, deleted_at AS deletedAt",
      label.name,
      label.color,
      label.description,
      label.labelId,
    )
    .one();
  return fromLabelRow(repoId, row);
}

/** Tombstone a label (`at`), or bring it back (null). Its issue_labels rows stay either way. */
function markLabelDeleted(
  sql: SqlStorage,
  labelId: number,
  at: Repo.Millis | null,
): void {
  sql
    .exec(
      "UPDATE labels SET deleted_at = ? WHERE label_id = ? RETURNING label_id",
      at,
      labelId,
    )
    .toArray();
}

/** The live labels on an issue, by name. */
function selectIssueLabels(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Issues.LabelVal[] {
  return sql
    .exec<LabelRow>(
      "SELECT " +
        LABEL_COLUMNS +
        " FROM issue_labels il JOIN labels l ON l.label_id = il.label_id " +
        "WHERE il.number = ? AND l.deleted_at IS NULL ORDER BY l.name",
      number,
    )
    .toArray()
    .map((row) => fromLabelRow(repoId, row));
}

function insertIssueLabel(
  sql: SqlStorage,
  number: number,
  labelId: number,
): void {
  sql
    .exec(
      "INSERT OR IGNORE INTO issue_labels (number, label_id) VALUES (?, ?) RETURNING number",
      number,
      labelId,
    )
    .toArray();
}

function deleteIssueLabel(
  sql: SqlStorage,
  number: number,
  labelId: number,
): void {
  sql
    .exec(
      "DELETE FROM issue_labels WHERE number = ? AND label_id = ? RETURNING number",
      number,
      labelId,
    )
    .toArray();
}

/**
 * Purge labels tombstoned before `before`, at most `page` of them, once their issue_labels rows are
 * gone, at most `most` of those: one bounded step of the aspect's alarm. Whether more are due.
 */
function purgeLabels(
  sql: SqlStorage,
  before: Repo.Millis,
  page: number,
  most: number,
): boolean {
  const ids = sql
    .exec<{ labelId: number }>(
      "SELECT label_id AS labelId FROM labels WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?",
      before,
      page + 1,
    )
    .toArray()
    .map((r) => r.labelId);
  const now = ids.slice(0, page);
  if (now.length > 0) {
    const list = JSON.stringify(now);
    const off = sql
      .exec(
        "DELETE FROM issue_labels WHERE (number, label_id) IN (SELECT number, label_id FROM issue_labels " +
          "WHERE label_id IN (SELECT value FROM json_each(?)) LIMIT ?) RETURNING number",
        list,
        most,
      )
      .toArray();
    if (off.length === most) return true;
    sql
      .exec(
        "DELETE FROM labels WHERE label_id IN (SELECT value FROM json_each(?)) RETURNING label_id",
        list,
      )
      .toArray();
  }
  return ids.length > page;
}

// ---- milestones ----

/** A live milestone. */
function selectMilestone(
  sql: SqlStorage,
  repoId: number,
  number: number,
): Issues.MilestoneVal | undefined {
  const row = selectMilestoneRow(sql, number);
  return row === undefined || row.deletedAt !== null
    ? undefined
    : fromMilestoneRow(repoId, row);
}

/** A milestone, live or tombstoned. */
function selectMilestoneRow(
  sql: SqlStorage,
  number: number,
): MilestoneRow | undefined {
  return sql
    .exec<MilestoneRow>(
      "SELECT " + MILESTONE_COLUMNS + " FROM milestones m WHERE m.number = ?",
      number,
    )
    .toArray()[0];
}

/** A live milestone by title. */
function selectMilestoneByTitle(
  sql: SqlStorage,
  repoId: number,
  title: string,
): Issues.MilestoneVal | undefined {
  const row = sql
    .exec<MilestoneRow>(
      "SELECT " +
        MILESTONE_COLUMNS +
        " FROM milestones m WHERE m.title = ? AND m.deleted_at IS NULL",
      title,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromMilestoneRow(repoId, row);
}

/** One page of live milestones in `state`, by number. */
function selectMilestones(
  sql: SqlStorage,
  repoId: number,
  state: Issues.State | "all",
  after: number,
  limit: number,
  skip = 0,
): Repo.Page<Issues.MilestoneVal> {
  const rows = sql
    .exec<MilestoneRow>(
      "SELECT " +
        MILESTONE_COLUMNS +
        " FROM milestones m WHERE m.deleted_at IS NULL AND (? = 'all' OR m.state = ?) AND m.number > ? " +
        "ORDER BY m.number LIMIT ? OFFSET ?",
      state,
      state,
      after,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => fromMilestoneRow(repoId, row)),
    next:
      rows.length > limit ? String(page[page.length - 1]?.number ?? 0) : null,
  };
}

function insertMilestone(
  sql: SqlStorage,
  milestone: Issues.MilestoneDef & {
    readonly state: Issues.State;
    readonly creator: Repo.Actor;
  },
  now: number,
): number {
  return sql
    .exec<{ number: number }>(
      "INSERT INTO milestones (title, description, state, due_on, creator_id, creator_owner_id, created_at, updated_at, closed_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
      milestone.title,
      milestone.description,
      milestone.state,
      milestone.dueOn,
      milestone.creator.accountId,
      milestone.creator.ownerId,
      now,
      now,
      milestone.state === "closed" ? now : null,
    )
    .one().number;
}

/** Set a milestone's defining fields and state, as a whole (the op merges the patch first). */
function updateMilestone(
  sql: SqlStorage,
  milestone: Issues.MilestoneRef &
    Issues.MilestoneDef & {
      readonly state: Issues.State;
      readonly closedAt: Repo.Millis | null;
    },
  now: number,
): void {
  sql
    .exec(
      "UPDATE milestones SET title = ?, description = ?, due_on = ?, state = ?, closed_at = ?, updated_at = ? " +
        "WHERE number = ? RETURNING number",
      milestone.title,
      milestone.description,
      milestone.dueOn,
      milestone.state,
      milestone.closedAt,
      now,
      milestone.number,
    )
    .toArray();
}

/** Tombstone a milestone (`at`), or bring it back (null). Issues keep its number either way. */
function markMilestoneDeleted(
  sql: SqlStorage,
  number: number,
  at: Repo.Millis | null,
): void {
  sql
    .exec(
      "UPDATE milestones SET deleted_at = ? WHERE number = ? RETURNING number",
      at,
      number,
    )
    .toArray();
}

/**
 * Purge milestones tombstoned before `before`, at most `page`, once no issue names them: at most `most`
 * issues are cleared a step. Whether more are due.
 */
function purgeMilestones(
  sql: SqlStorage,
  before: Repo.Millis,
  page: number,
  most: number,
): boolean {
  const numbers = sql
    .exec<{ number: number }>(
      "SELECT number FROM milestones WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?",
      before,
      page + 1,
    )
    .toArray()
    .map((r) => r.number);
  const now = numbers.slice(0, page);
  if (now.length > 0) {
    const list = JSON.stringify(now);
    // Their counts first: past the restore window nothing reads them, and with no row the count's
    // trigger (migrations/issues/0028) writes nothing for each issue cleared below.
    sql.exec(
      "DELETE FROM milestone_counts WHERE number IN (SELECT value FROM json_each(?))",
      list,
    );
    const cleared = sql
      .exec(
        "UPDATE issues SET milestone = NULL WHERE number IN (SELECT number FROM issues " +
          "WHERE milestone IN (SELECT value FROM json_each(?)) LIMIT ?) RETURNING number",
        list,
        most,
      )
      .toArray();
    if (cleared.length === most) return true;
    sql
      .exec(
        "DELETE FROM milestones WHERE number IN (SELECT value FROM json_each(?)) RETURNING number",
        list,
      )
      .toArray();
  }
  return numbers.length > page;
}

/** Which of `numbers` are issues here, not pull requests: open ones first, then newest first. */
function selectNamed(
  sql: SqlStorage,
  numbers: readonly number[],
): { number: number; title: string; state: "open" | "closed" }[] {
  return sql
    .exec<{ number: number; title: string; state: "open" | "closed" }>(
      "SELECT i.number, i.title, i.state FROM json_each(?) n CROSS JOIN issues i ON i.number = n.value " +
        "WHERE i.is_pull = 0 ORDER BY i.state = 'open' DESC, i.number DESC",
      JSON.stringify(numbers),
    )
    .toArray();
}

// ---- assignees and mentions ----

function selectAssignees(sql: SqlStorage, number: number): Repo.AccountId[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT account_id AS accountId FROM issue_assignees WHERE number = ? ORDER BY account_id",
      number,
    )
    .toArray()
    .map((r) => r.accountId);
}

/**
 * Assign `accountId`, keeping the act that did it (Acts.NOBODY: githost itself, and no one's to start
 * an agent with).
 */
function insertAssignee(
  sql: SqlStorage,
  number: number,
  accountId: Repo.AccountId,
  act: Acts.Id,
): void {
  sql
    .exec(
      "INSERT OR IGNORE INTO issue_assignees (number, account_id, act) VALUES (?, ?, ?) RETURNING number",
      number,
      accountId,
      act,
    )
    .toArray();
  subscribe(sql, number, [accountId], "assign", Date.now());
}

/** An issue's or pull request's assignee, and the act that assigned them. */
interface Assigned {
  readonly accountId: Repo.AccountId;
  readonly act: Acts.Id;
}

/** Issue `number`'s assignees, with who assigned each (at most MAX_ASSIGNEES: one range of the key). */
function selectAssigned(sql: SqlStorage, number: number): Assigned[] {
  return sql
    .exec<{ accountId: number; act: number }>(
      "SELECT account_id AS accountId, act FROM issue_assignees WHERE number = ? ORDER BY account_id",
      number,
    )
    .toArray();
}

function deleteAssignee(
  sql: SqlStorage,
  number: number,
  accountId: Repo.AccountId,
): void {
  sql
    .exec(
      "DELETE FROM issue_assignees WHERE number = ? AND account_id = ? RETURNING number",
      number,
      accountId,
    )
    .toArray();
}

/** The most open issues and pull requests looked at for whose they are: the newest. */
const OPEN_WORK_SCAN = 200;

/**
 * Who has work open here: the authors and assignees of the newest open issues and pull requests, at most
 * `limit`. CROSS JOIN keeps the open ones outermost: left to itself, SQLite walks every assignment there is.
 */
function selectWithOpenWork(sql: SqlStorage, limit: number): Repo.AccountId[] {
  return sql
    .exec<{ id: number }>(
      "WITH open AS (SELECT number, author_id FROM issues WHERE state = 'open' ORDER BY number DESC LIMIT ?1) " +
        "SELECT author_id AS id FROM open UNION " +
        "SELECT a.account_id FROM open o CROSS JOIN issue_assignees a ON a.number = o.number ORDER BY id LIMIT ?2",
      OPEN_WORK_SCAN,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** Open issues and pull requests `accountId` is assigned, by number, at most `limit`. */
function selectOpenAssignedTo(
  sql: SqlStorage,
  accountId: Repo.AccountId,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT a.number FROM issue_assignees a JOIN issues i ON i.number = a.number " +
        "WHERE a.account_id = ? AND i.state = 'open' ORDER BY a.number LIMIT ?",
      accountId,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/**
 * Open pull requests `authorId` wrote that don't have `assignee` yet and have room for one, by
 * number, at most `limit`.
 */
function selectOpenPullsWithout(
  sql: SqlStorage,
  authorId: Repo.AccountId,
  assignee: Repo.AccountId,
  room: number,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT i.number FROM issues i WHERE i.author_id = ? AND i.is_pull = 1 AND i.state = 'open' " +
        "AND NOT EXISTS (SELECT 1 FROM issue_assignees a WHERE a.number = i.number AND a.account_id = ?) " +
        "AND (SELECT count(*) FROM issue_assignees a WHERE a.number = i.number) < ? " +
        "ORDER BY i.number LIMIT ?",
      authorId,
      assignee,
      room,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/** Remember that an issue mentioned these accounts (the `mentioned` filter); those it hadn't before. */
function insertMentions(
  sql: SqlStorage,
  number: number,
  accounts: readonly Repo.AccountId[],
): Repo.AccountId[] {
  if (accounts.length === 0) return [];
  subscribe(sql, number, accounts, "mention", Date.now());
  return sql
    .exec<{ accountId: number }>(
      "INSERT OR IGNORE INTO issue_mentions (number, account_id) SELECT ?, value FROM json_each(?) RETURNING account_id AS accountId",
      number,
      JSON.stringify(accounts),
    )
    .toArray()
    .map((r) => r.accountId);
}

/** An agent acted here: what it was answered is behind it, so its question no longer stands. */
function settleAnswered(
  sql: SqlStorage,
  number: number,
  asker: Repo.AccountId,
): void {
  sql.exec(
    "DELETE FROM issue_asks WHERE number = ? AND asker_id = ? AND answered = 1",
    number,
    asker,
  );
}

/** An agent said it can't go on until each account it mentions here answers, or (`asks` false) that it can. */
function setAsked(
  sql: SqlStorage,
  number: number,
  asker: Repo.AccountId,
  mentions: readonly Repo.AccountId[],
  asks: boolean,
): void {
  if (mentions.length === 0) return;
  const ids = JSON.stringify(mentions);
  if (asks)
    sql.exec(
      "INSERT INTO issue_asks (number, asker_id, account_id) SELECT ?, ?, value FROM json_each(?) WHERE true " +
        "ON CONFLICT DO UPDATE SET answered = 0",
      number,
      asker,
      ids,
    );
  else
    sql.exec(
      "DELETE FROM issue_asks WHERE number = ? AND asker_id = ? AND account_id IN (SELECT value FROM json_each(?))",
      number,
      asker,
      ids,
    );
}

/** Whether an agent other than `but` can't go on until `account` answers here. */
function asksStill(
  sql: SqlStorage,
  number: number,
  account: Repo.AccountId,
  but: Repo.AccountId,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_asks WHERE number = ? AND account_id = ? AND answered = 0 AND asker_id <> ? LIMIT 1",
        number,
        account,
        but,
      )
      .toArray().length > 0
  );
}

/** The agents a comment by `account` here answers (answerAskers), changing nothing. */
function selectAskers(
  sql: SqlStorage,
  number: number,
  account: Repo.AccountId,
): Repo.AccountId[] {
  return sql
    .exec<{ asker: number }>(
      "SELECT asker_id AS asker FROM issue_asks WHERE number = ? AND account_id = ?",
      number,
      account,
    )
    .toArray()
    .map((r) => r.asker);
}

/**
 * `account` wrote here: the agents that can't go on without its answer. Each hears what it writes next too,
 * until it acts here itself, or only this once (`once`).
 */
function answerAskers(
  sql: SqlStorage,
  number: number,
  account: Repo.AccountId,
  once: boolean,
): { readonly asker: Repo.AccountId; readonly first: boolean }[] {
  const askers = sql
    .exec<{ asker: number; answered: number }>(
      "SELECT asker_id AS asker, answered FROM issue_asks WHERE number = ? AND account_id = ?",
      number,
      account,
    )
    .toArray();
  if (once && askers.length > 0)
    sql.exec(
      "DELETE FROM issue_asks WHERE number = ? AND account_id = ?",
      number,
      account,
    );
  else if (askers.some((a) => a.answered === 0))
    sql.exec(
      "UPDATE issue_asks SET answered = 1 WHERE number = ? AND account_id = ? AND answered = 0",
      number,
      account,
    );
  return askers.map((a) => ({ asker: a.asker, first: a.answered === 0 }));
}

// ---- comments ----

/** Up to `limit` of an item's live comments past comment `after`, by id, with their text. */
function selectCommentsAfter(
  sql: SqlStorage,
  number: number,
  after: number,
  limit: number,
): {
  readonly commentId: number;
  readonly body: string;
  readonly authorOutside: string | null;
}[] {
  return sql
    .exec<{ commentId: number; body: string; authorOutside: string | null }>(
      "SELECT comment_id AS commentId, body, author_outside AS authorOutside FROM issue_comments " +
        "WHERE number = ? AND comment_id > ? " +
        "AND deleted_at IS NULL ORDER BY comment_id LIMIT ?",
      number,
      after,
      limit,
    )
    .toArray();
}

/** An item's live comments' bodies, oldest first, at most `limit`: what its search text is made of. */
function selectCommentBodies(
  sql: SqlStorage,
  number: number,
  limit: number,
): string[] {
  return sql
    .exec<{ readonly body: string }>(
      "SELECT body FROM issue_comments WHERE number = ? AND deleted_at IS NULL " +
        "ORDER BY created_at, comment_id LIMIT ?",
      number,
      limit,
    )
    .toArray()
    .map((r) => r.body);
}

/** An item's last `limit` live comments written by `until`, newest first: who wrote each, and its text. */
function selectLatestTexts(
  sql: SqlStorage,
  number: number,
  until: number,
  limit: number,
): {
  readonly id: number;
  readonly authorId: number;
  readonly body: string;
  readonly at: number;
}[] {
  return sql
    .exec<{ id: number; authorId: number; body: string; at: number }>(
      "SELECT comment_id AS id, author_id AS authorId, body, created_at AS at FROM issue_comments WHERE number = ? AND created_at <= ? " +
        "AND deleted_at IS NULL ORDER BY created_at DESC, comment_id DESC LIMIT ?",
      number,
      until,
      limit,
    )
    .toArray();
}

/** Pull request `number` as whoever merged it left it: who opened it, and its description. Undefined unless it's merged. */
function selectMerged(
  sql: SqlStorage,
  number: number,
):
  | {
      readonly number: number;
      readonly authorId: number;
      readonly body: string;
      readonly at: number;
    }
  | undefined {
  return sql
    .exec<{ number: number; authorId: number; body: string; at: number }>(
      "SELECT number, author_id AS authorId, body, merged_at AS at FROM issues WHERE number = ? AND is_pull = 1 AND merged_at IS NOT NULL",
      number,
    )
    .toArray()[0];
}

type CommentInsert = Omit<Issues.CommentDef, "author"> & {
  readonly author: Repo.Actor;
  readonly authorRelation: Issues.AuthorRelation;
  /** Who wrote it, as they stood: it names the session an agent wrote it in. */
  readonly act: Acts.Def;
  readonly createdAt: Repo.Millis;
  /** The judged reach choices (issues-reach.ts); none when absent. */
  readonly reach?: Issues.ReachChoices;
};

function insertComment(
  sql: SqlStorage,
  repoId: number,
  comment: CommentInsert,
): Issues.CommentVal {
  const row = sql
    .exec<CommentRow>(
      "INSERT INTO issue_comments (number, author_id, author_owner_id, author_via, author_via_app, author_relation, " +
        "act, body, created_at, reach) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        COMMENT_COLUMNS,
      comment.issue,
      comment.author.accountId,
      comment.author.ownerId,
      comment.author.via ?? null,
      comment.author.viaApp ?? null,
      comment.authorRelation,
      ActsSql.put(sql, comment.act),
      comment.body,
      comment.createdAt,
      IssuesReach.storedReach(comment.reach ?? new Map()),
    )
    .one();
  subscribe(
    sql,
    comment.issue,
    [comment.author.accountId],
    "comment",
    comment.createdAt,
  );
  return fromCommentRow(repoId, row, noReactions());
}

/** A comment's row, live or tombstoned. */
function selectCommentRow(
  sql: SqlStorage,
  commentId: number,
): CommentRow | undefined {
  return sql
    .exec<CommentRow>(
      "SELECT " + COMMENT_COLUMNS + " FROM issue_comments WHERE comment_id = ?",
      commentId,
    )
    .toArray()[0];
}

/**
 * A comment reached by its id from outside the issue (its route, a reaction, its history, the feed's
 * words): none while its issue is deleted (githost#551). An issue's own reads come through the issue,
 * which already answers 410, so they read selectCommentRow.
 */
function selectShownCommentRow(
  sql: SqlStorage,
  commentId: number,
): CommentRow | undefined {
  return sql
    .exec<CommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM issue_comments WHERE comment_id = ? AND number NOT IN (SELECT number FROM issues_hidden)",
      commentId,
    )
    .toArray()[0];
}

/** A live comment. */
function selectComment(
  sql: SqlStorage,
  repoId: number,
  commentId: number,
): Issues.CommentVal | undefined {
  const row = selectCommentRow(sql, commentId);
  return row === undefined || row.deletedAt !== null
    ? undefined
    : selectKeptComment(sql, repoId, commentId);
}

/** A comment, live or deleted and still kept: a webhook for its deletion says what it was. */
function selectKeptComment(
  sql: SqlStorage,
  repoId: number,
  commentId: number,
): Issues.CommentVal | undefined {
  const row = selectCommentRow(sql, commentId);
  return row === undefined
    ? undefined
    : fromCommentRow(
        repoId,
        row,
        selectReactionCounts(sql, "issue-comment", row.commentId),
      );
}

/**
 * The rename that gave issue `number` its `title`: when, by whom, and what it was called before. Undefined when its
 * newest rename gave it another, since a title restored from its history isn't a rename. 1 row, on issue_events_renamed.
 */
function selectRenamed(
  sql: SqlStorage,
  repoId: number,
  { number, title }: Pick<Issues.Val, "number" | "title">,
): Issues.Renamed | undefined {
  const row = sql
    .exec<EventRow>(
      "SELECT " +
        EVENT_COLUMNS +
        " FROM issue_events WHERE number = ? AND event = 'renamed' ORDER BY event_id DESC LIMIT 1",
      number,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  const { data, actor, at } = fromEventRow(sql, repoId, row);
  return data.event === "renamed" && data.to === title && actor !== null
    ? { at, by: actor, from: data.from }
    : undefined;
}

/**
 * The newest `limit` live comments on issue `number` by `author`, oldest first, among its newest `among`: a seek on
 * issue_comments_timeline, at most `among` rows of it.
 */
function selectLatestBy(
  sql: SqlStorage,
  repoId: number,
  number: number,
  author: Repo.Author,
  limit: number,
  among: number,
): Issues.CommentVal[] {
  return sql
    .exec<CommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM (SELECT * FROM issue_comments WHERE number = ?1 AND deleted_at IS NULL " +
        "ORDER BY created_at DESC, comment_id DESC LIMIT ?2) " +
        "WHERE author_id = ?3 AND author_outside IS ?4 ORDER BY created_at DESC, comment_id DESC LIMIT ?5",
      number,
      among,
      accountOf(author).accountId,
      storedOutside(author),
      limit,
    )
    .toArray()
    .toReversed()
    .map((row) =>
      fromCommentRow(
        repoId,
        row,
        selectReactionCounts(sql, "issue-comment", row.commentId),
      ),
    );
}

/**
 * One page of an issue's live comments, oldest first, after comment `after`. Oldest by when each was
 * written, then by id: the two differ only for an imported comment, written at
 * its commit's time after the file's other comments had their ids. The page key is still a comment
 * id: the page starts after that comment's place, or, when it has been purged, after the newest
 * written up to it.
 */
function selectComments(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: number,
  limit: number,
  skip = 0,
  /** Only those changed at or after it. */
  since = 0,
): Repo.Page<Issues.CommentVal> {
  const rows = sql
    .exec<CommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM issue_comments WHERE number = ?1 AND deleted_at IS NULL " +
        // Added only for a later page: "?2 = 0 OR …" would keep the comparison from seeking the index.
        (after === 0
          ? ""
          : "AND (created_at, comment_id) > (" +
            "COALESCE((SELECT created_at FROM issue_comments WHERE comment_id = ?2), " +
            "(SELECT MAX(created_at) FROM issue_comments WHERE number = ?1 AND deleted_at IS NULL AND comment_id <= ?2), 0), ?2) ") +
        "AND COALESCE(updated_at, created_at) >= ?5 " +
        "ORDER BY created_at, comment_id LIMIT ?3 OFFSET ?4",
      number,
      after,
      limit + 1,
      skip,
      since,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) =>
      fromCommentRow(
        repoId,
        row,
        selectReactionCounts(sql, "issue-comment", row.commentId),
      ),
    ),
    next:
      rows.length > limit
        ? String(page[page.length - 1]?.commentId ?? 0)
        : null,
  };
}

/**
 * One page of the repository's live comments, on every issue and pull request, in `order`, after the
 * comment at `after` and changed at or after `since` (GitHub's `GET /repos/:o/:r/issues/comments`).
 * Comments on what's `withheld` are passed over here, not taken off the page after, so a page is as full,
 * and its `next` as true, as if they weren't there. Nothing withheld, which is nearly always, reads no more.
 */
function selectRepoComments(
  sql: SqlStorage,
  repoId: number,
  order: CommentOrder.CommentOrder,
  after: CommentOrder.CommentPlace | null,
  limit: number,
  skip = 0,
  since = 0,
  withheld: Withheld = [],
): Repo.Page<Issues.CommentVal> {
  const page = CommentOrder.commentPage(
    order,
    after,
    since,
    CommentOrder.shorterByChange(sql, "issue_comments", order, after, since),
  );
  const rows = sql
    .exec<CommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM issue_comments WHERE deleted_at IS NULL AND " +
        page.where +
        // A deleted issue's comments wait for its purge unread (githost#551): issues_hidden is small, and
        // its primary key answers the NOT IN.
        " AND number NOT IN (SELECT number FROM issues_hidden)" +
        notWithheld(
          withheld,
          "(SELECT i.is_pull FROM issues i WHERE i.number = issue_comments.number)",
        ) +
        " ORDER BY " +
        page.order +
        " LIMIT ? OFFSET ?",
      ...page.args,
      limit + 1,
      skip,
    )
    .toArray();
  const shown = rows.slice(0, limit);
  const last = shown.at(-1);
  return {
    items: shown.map((row) =>
      fromCommentRow(
        repoId,
        row,
        selectReactionCounts(sql, "issue-comment", row.commentId),
      ),
    ),
    next:
      rows.length > limit && last !== undefined
        ? CommentOrder.cursorAfter(order, last)
        : null,
  };
}

/** An issue's last `last` live comments, oldest first: the newest read backwards, then turned. */
function selectLastComments(
  sql: SqlStorage,
  repoId: number,
  number: number,
  last: number,
): Issues.CommentVal[] {
  return sql
    .exec<CommentRow>(
      "SELECT " +
        COMMENT_COLUMNS +
        " FROM issue_comments WHERE number = ? AND deleted_at IS NULL " +
        "ORDER BY created_at DESC, comment_id DESC LIMIT ?",
      number,
      last,
    )
    .toArray()
    .reverse()
    .map((row) =>
      fromCommentRow(
        repoId,
        row,
        selectReactionCounts(sql, "issue-comment", row.commentId),
      ),
    );
}

/**
 * `relation`: how its author stands, when they're the one rewriting it; else it stays as it was. `edited`: who changed
 * its words; undefined where only ticks differ.
 */
function updateCommentBody(
  sql: SqlStorage,
  commentId: number,
  body: string,
  edited: Issues.LastEdit | undefined,
  relation: Issues.AuthorRelation | undefined,
  now: Repo.Millis,
): void {
  sql
    .exec(
      "UPDATE issue_comments SET body = ?1, author_relation = COALESCE(?2, author_relation), updated_at = ?3, version = version + 1, " +
        // Both or neither: an editor nobody kept isn't the one before.
        "edited_at = COALESCE(?4, edited_at), edited_by = CASE WHEN ?4 IS NULL THEN edited_by ELSE ?5 END " +
        "WHERE comment_id = ?6 RETURNING comment_id",
      body,
      relation ?? null,
      now,
      edited?.at ?? null,
      edited?.by ?? null,
      commentId,
    )
    .toArray();
}

/** Pin a comment (`by`, at `at`), or unpin it (null). Its words and its version stay. */
function setPin(
  sql: SqlStorage,
  commentId: number,
  pin: Issues.CommentPin | null,
): void {
  sql
    .exec(
      "UPDATE issue_comments SET pinned_at = ?, pinned_by = ? WHERE comment_id = ? RETURNING comment_id",
      pin?.at ?? null,
      pin?.by ?? null,
      commentId,
    )
    .toArray();
}

/** How many comments are pinned on an issue. */
function countPinned(sql: SqlStorage, number: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM issue_comments WHERE number = ? AND pinned_at IS NOT NULL",
      number,
    )
    .one().n;
}

/**
 * An issue's pinned comments, oldest first, of a timeline of `total` items. A deleted one isn't pinned
 * (markCommentDeleted). Each one's place is counted from the next one's, so together they walk the timeline once.
 */
function selectPinned(
  sql: SqlStorage,
  repoId: number,
  number: number,
  total: number,
): Issues.Pinned[] {
  const keys = sql
    .exec<{ id: number; at: number }>(
      "SELECT comment_id AS id, created_at AS at FROM issue_comments " +
        "WHERE number = ? AND pinned_at IS NOT NULL ORDER BY created_at, comment_id LIMIT ?",
      number,
      Issues.MAX_PINNED,
    )
    .toArray();
  let offset = total;
  let after = 0;
  let until: { readonly id: number; readonly at: number } = {
    id: Number.MAX_SAFE_INTEGER,
    at: Number.MAX_SAFE_INTEGER,
  };
  return keys.reduceRight<Issues.Pinned[]>((later, key) => {
    const { comments, events } = countBetween(sql, number, key, until);
    offset -= comments + events;
    after += comments;
    until = key;
    const comment = selectComment(sql, repoId, key.id);
    return comment === undefined
      ? later
      : [
          {
            comment,
            before: timelineCursor(
              { kind: "comment", id: key.id - 1, at: key.at },
              offset,
            ),
            // It counts itself.
            after: after - 1,
          },
          ...later,
        ];
  }, []);
}

/** How many of an issue's comments and events are from comment `from` up to comment `until`, which isn't counted. */
function countBetween(
  sql: SqlStorage,
  number: number,
  from: { readonly id: number; readonly at: number },
  until: { readonly id: number; readonly at: number },
): { readonly comments: number; readonly events: number } {
  // At one time comments sort before events, so the events at `from`'s time are in, and those at `until`'s aren't.
  return sql
    .exec<{ comments: number; events: number }>(
      "SELECT (SELECT COUNT(*) FROM issue_comments WHERE number = ?1 AND deleted_at IS NULL AND (created_at, comment_id) >= (?2, ?3) AND (created_at, comment_id) < (?4, ?5)) AS comments, " +
        "(SELECT COUNT(*) FROM issue_events WHERE number = ?1 AND at >= ?2 AND at < ?4) AS events",
      number,
      from.at,
      from.id,
      until.at,
      until.id,
    )
    .one();
}

/** Tombstone a comment (by whom, when), or bring it back (`at` null). One deleted comes off the top, and comes back unpinned. */
function markCommentDeleted(
  sql: SqlStorage,
  commentId: number,
  at: Repo.Millis | null,
  by: Repo.AccountId | null,
): void {
  sql
    .exec(
      "UPDATE issue_comments SET deleted_at = ?, deleted_by = ?, version = version + 1, pinned_at = NULL, pinned_by = NULL WHERE comment_id = ? RETURNING comment_id",
      at,
      by,
      commentId,
    )
    .toArray();
}

/**
 * Delete the reactions on `ids`, at most `most`: a step of purging what they're on. Whether that many
 * went, so some may be left and what they're on has to stay for now.
 */
function purgeReactions(
  sql: SqlStorage,
  kind: "issue-comment" | "review-comment",
  ids: readonly number[],
  most: number,
): boolean {
  const gone = sql
    .exec(
      "DELETE FROM reactions WHERE (subject_kind, subject_id, account_id, content) IN (" +
        "SELECT subject_kind, subject_id, account_id, content FROM reactions " +
        "WHERE subject_kind = ? AND subject_id IN (SELECT value FROM json_each(?)) LIMIT ?) RETURNING subject_id",
      kind,
      JSON.stringify(ids),
      most,
    )
    .toArray();
  return gone.length === most;
}

/**
 * Purge comments tombstoned before `before`, at most `page`, once their reactions are gone, at most
 * `most` of those a step. Whether more are due.
 */
function purgeComments(
  sql: SqlStorage,
  before: Repo.Millis,
  page: number,
  most: number,
): boolean {
  const ids = sql
    .exec<{ commentId: number }>(
      "SELECT comment_id AS commentId FROM issue_comments WHERE deleted_at IS NOT NULL AND deleted_at < ? LIMIT ?",
      before,
      page + 1,
    )
    .toArray()
    .map((r) => r.commentId);
  const now = ids.slice(0, page);
  if (now.length > 0) {
    if (purgeReactions(sql, "issue-comment", now, most)) return true;
    const list = JSON.stringify(now);
    sql
      .exec(
        "DELETE FROM issue_comments WHERE comment_id IN (SELECT value FROM json_each(?)) RETURNING comment_id",
        list,
      )
      .toArray();
  }
  return ids.length > page;
}

/**
 * The latest live comment on an issue by `author` (or, with `others`, by anyone else), at or
 * before `before`; 0 if none. A pull request's turn-taking reads it.
 */
function selectLastCommentAt(
  sql: SqlStorage,
  number: number,
  author: Repo.AccountId,
  others: boolean,
  before: number,
): number {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(created_at) AS at FROM issue_comments WHERE number = ? AND deleted_at IS NULL AND author_id " +
          (others ? "<>" : "=") +
          " ? AND created_at <= ?",
        number,
        author,
        before,
      )
      .one().at ?? 0
  );
}

/** How many of a conversation's newest comments are looked at for one of an account's own. */
const COMMENTED_LOOK = 50;

/** When `author` last commented on `number`, among its COMMENTED_LOOK newest comments; undefined where none is theirs. */
function selectCommentedAt(
  sql: SqlStorage,
  number: number,
  author: number,
): number | undefined {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(created_at) AS at FROM (SELECT created_at, author_id FROM issue_comments " +
          "WHERE number = ? AND deleted_at IS NULL ORDER BY created_at DESC, comment_id DESC LIMIT ?) WHERE author_id = ?",
        number,
        COMMENTED_LOOK,
        author,
      )
      .one().at ?? undefined
  );
}

/** That a comment names an agent, whose id the rest of the test says: its account_id ends this. */
const NAMES =
  "EXISTS (SELECT 1 FROM mention_heard WHERE subject_kind = 'issue-comment' " +
  "AND subject_id = CAST(issue_comments.comment_id AS TEXT) AND account_id ";

/**
 * Whose comments on a pull request are a turn in its conversation (PullsOps.waitingOn): a person's here, and those of
 * the agents in `asked`. Not a mod's (its id is below 0, as every built-in bot's), nor a remark of an agent that nobody
 * asked, such as a site host's with its preview link: neither is a word on the work, and an author that has stopped never
 * answers one, so nobody would be waited on any more (githost#1113). Nor one brought from GitHub, as with reviews. Nor
 * somebody's word to an agent in `asked`, naming it and not the author: "@lead, could you look?" asks the author for nothing
 * (githost#1197). One of `asked` that names another is giving its own answer, which is the author's to read.
 * Only agents named are kept by comment, so a person whose change it is, named beside one, isn't seen here.
 * Binds: ?1 the pull request's number, ?2 its author, ?3 `asked`.
 */
const TAKES_TURN =
  "number = ?1 AND deleted_at IS NULL AND author_id <> ?2 " +
  "AND author_outside IS NULL AND author_id >= 0 AND (author_id < " +
  String(AGENT_IDS) +
  " OR author_id IN (SELECT value FROM json_each(?3))) " +
  "AND (author_id IN (SELECT value FROM json_each(?3)) OR NOT " +
  NAMES +
  "IN (SELECT value FROM json_each(?3))) OR " +
  NAMES +
  "= ?2))";

/** When anyone but `author` last commented on a pull request and took a turn with it; 0 if nobody has. */
function selectLastTurnAt(
  sql: SqlStorage,
  number: number,
  author: Repo.AccountId,
  asked: readonly Repo.AccountId[],
): number {
  return (
    sql
      .exec<{ at: number | null }>(
        "SELECT MAX(created_at) AS at FROM issue_comments WHERE " + TAKES_TURN,
        number,
        author,
        JSON.stringify(asked),
      )
      .one().at ?? 0
  );
}

/** Who other than `author` commented on a pull request in (since, until], and took a turn with it. */
function selectCommenters(
  sql: SqlStorage,
  number: number,
  author: Repo.AccountId,
  asked: readonly Repo.AccountId[],
  since: number,
  until: number,
): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT DISTINCT author_id AS accountId FROM issue_comments WHERE created_at > ?4 AND created_at <= ?5 AND " +
        TAKES_TURN,
      number,
      author,
      JSON.stringify(asked),
      since,
      until,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** At most `limit` issues and pulls past `after`, by number, the deleted ones too. */
function selectNumbersAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM (SELECT number FROM issues WHERE number > ?1 " +
        "UNION ALL SELECT number FROM issues_hidden WHERE number > ?1) ORDER BY number LIMIT ?2",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/** At most `limit` labels past `after`, by id, the deleted ones too: an issue may still carry one. */
function selectLabelIdsAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ labelId: number }>(
      "SELECT label_id AS labelId FROM labels WHERE label_id > ? ORDER BY label_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.labelId);
}

/** Milestones past number `after`, deleted ones too: at most `limit` numbers. */
function selectMilestoneNumbersAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM milestones WHERE number > ? ORDER BY number LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.number);
}

/** One person an issue has had, and where a page of them goes on: its number, then `id`. */
interface PersonRow {
  readonly [column: string]: number;
  readonly number: number;
  /** The comment's id, or the account mentioned. */
  readonly id: number;
  readonly accountId: number;
}

/** At most `limit` comments past `after` (an issue's number, then a comment's id) and who wrote each. */
function selectCommentersAfter(
  sql: SqlStorage,
  after: readonly [number, number],
  limit: number,
): PersonRow[] {
  return sql
    .exec<PersonRow>(
      "SELECT number, comment_id AS id, CASE WHEN deleted_at IS NULL THEN author_id ELSE 0 END AS accountId " +
        "FROM issue_comments WHERE (number, comment_id) > (?, ?) ORDER BY number, comment_id LIMIT ?",
      ...after,
      limit,
    )
    .toArray();
}

/** At most `limit` mentions past `after` (an issue's number, then an account). */
function selectMentionedAfter(
  sql: SqlStorage,
  after: readonly [number, number],
  limit: number,
): PersonRow[] {
  return sql
    .exec<PersonRow>(
      "SELECT number, account_id AS id, account_id AS accountId FROM issue_mentions " +
        "WHERE (number, account_id) > (?, ?) ORDER BY number, account_id LIMIT ?",
      ...after,
      limit,
    )
    .toArray();
}

// ---- subscriptions ----

/**
 * Subscribe each account to the issue for `reason`, unless it already is, or unsubscribed itself:
 * the first reason stays, and only the account's own watch undoes its unwatch (watchIssue).
 */
function subscribe(
  sql: SqlStorage,
  number: number,
  accounts: readonly number[],
  reason: Issues.SubscribedBy,
  at: number,
): void {
  if (accounts.length === 0) return;
  sql.exec(
    "INSERT OR IGNORE INTO issue_subscriptions (number, account_id, subscribed, reason, at) " +
      "SELECT ?, value, 1, ?, ? FROM json_each(?)",
    number,
    reason,
    at,
    JSON.stringify(accounts),
  );
}

/** The account's own watch (`manual`) or unwatch of the issue, over whatever subscribed it before. */
function watchIssue(
  sql: SqlStorage,
  number: number,
  accountId: number,
  on: boolean,
  at: number,
): void {
  sql.exec(
    "INSERT INTO issue_subscriptions (number, account_id, subscribed, reason, at) VALUES (?, ?, ?, 'manual', ?) " +
      "ON CONFLICT (number, account_id) DO UPDATE SET subscribed = excluded.subscribed, reason = excluded.reason, at = excluded.at",
    number,
    accountId,
    on ? 1 : 0,
    at,
  );
}

/** An account's subscription to the issue: subscribed or not, why and since when; undefined: none. */
function selectSubscription(
  sql: SqlStorage,
  number: number,
  accountId: number,
): Issues.Subscription | undefined {
  const row = sql
    .exec<{ subscribed: number; reason: string; at: number }>(
      "SELECT subscribed, reason, at FROM issue_subscriptions WHERE number = ? AND account_id = ?",
      number,
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : subscriptionOf(number, row);
}

/** A row's subscription; a reason no migration wrote reads as `manual`. */
function subscriptionOf(
  number: number,
  row: { subscribed: number; reason: string; at: number },
): Issues.Subscription {
  return {
    number,
    subscribed: row.subscribed === 1,
    reason: Issues.SUBSCRIBED_BY.find((r) => r === row.reason) ?? "manual",
    at: row.at,
  };
}

/** The issues an account is subscribed to here, newest first, those before number `before` where it's given, at most `limit`. */
function selectSubscribedBy(
  sql: SqlStorage,
  accountId: number,
  before: number | undefined,
  limit: number,
): Issues.Subscription[] {
  return sql
    .exec<{ number: number; subscribed: number; reason: string; at: number }>(
      "SELECT number, subscribed, reason, at FROM issue_subscriptions INDEXED BY issue_subscriptions_account " +
        "WHERE account_id = ? AND subscribed = 1 AND number < ? ORDER BY number DESC LIMIT ?",
      accountId,
      before ?? Number.MAX_SAFE_INTEGER,
      limit,
    )
    .toArray()
    .map((r) => subscriptionOf(r.number, r));
}

/** Of `accounts`, those who unsubscribed themselves from the issue. */
function selectUnsubscribed(
  sql: SqlStorage,
  number: number,
  accounts: readonly number[],
): Set<number> {
  if (accounts.length === 0) return new Set();
  return new Set(
    sql
      .exec<{ accountId: number }>(
        "SELECT account_id AS accountId FROM issue_subscriptions WHERE number = ? AND subscribed = 0 " +
          "AND account_id IN (SELECT value FROM json_each(?))",
        number,
        JSON.stringify(accounts),
      )
      .toArray()
      .map((r) => r.accountId),
  );
}

/** An issue's subscribers, by account after `after`, at most `limit`: a page of whom it tells. */
function selectSubscribers(
  sql: SqlStorage,
  number: number,
  after: number,
  limit: number,
): { readonly accountId: number; readonly reason: Issues.SubscribedBy }[] {
  return sql
    .exec<{
      accountId: number;
      subscribed: number;
      reason: string;
      at: number;
    }>(
      "SELECT account_id AS accountId, subscribed, reason, at FROM issue_subscriptions WHERE number = ? AND subscribed = 1 " +
        "AND account_id > ? ORDER BY account_id LIMIT ?",
      number,
      after,
      limit,
    )
    .toArray()
    .map((r) => ({
      accountId: r.accountId,
      reason: subscriptionOf(number, r).reason,
    }));
}

/**
 * Everyone an issue has subscribed, whether or not they unsubscribed since, by account after `after`,
 * at most `limit`: a page of who may hold a line about it.
 */
function selectEverSubscribed(
  sql: SqlStorage,
  number: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT account_id AS accountId FROM issue_subscriptions WHERE number = ? AND account_id > ? " +
        "ORDER BY account_id LIMIT ?",
      number,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** Of `accounts`, those the issue ever subscribed, and whether each still is: one who unsubscribed isn't. */
function selectSubscriptionsOf(
  sql: SqlStorage,
  number: number,
  accounts: readonly number[],
): Map<number, boolean> {
  return new Map(
    sql
      .exec<{ accountId: number; subscribed: number }>(
        "SELECT account_id AS accountId, subscribed FROM issue_subscriptions WHERE number = ? " +
          "AND account_id IN (SELECT value FROM json_each(?))",
        number,
        JSON.stringify(accounts),
      )
      .toArray()
      .map((r) => [r.accountId, r.subscribed === 1]),
  );
}

/** Of `accounts`, those the issue has ever subscribed. */
function selectSubscribedOf(
  sql: SqlStorage,
  number: number,
  accounts: readonly number[],
): Set<number> {
  return new Set(
    sql
      .exec<{ accountId: number }>(
        "SELECT account_id AS accountId FROM issue_subscriptions WHERE number = ? " +
          "AND account_id IN (SELECT value FROM json_each(?))",
        number,
        JSON.stringify(accounts),
      )
      .toArray()
      .map((r) => r.accountId),
  );
}

/** Who has commented on an issue, by account after `after`, at most `limit`: a page of participants. */
function selectParticipants(
  sql: SqlStorage,
  number: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT DISTINCT author_id AS accountId FROM issue_comments WHERE number = ? AND deleted_at IS NULL " +
        "AND author_id > ? ORDER BY author_id LIMIT ?",
      number,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** What an account has authored here: pull requests, and how many of them merged (author_association). */
type AuthorHistory = { readonly pulls: number; readonly mergedPulls: number };

function selectAuthorHistory(
  sql: SqlStorage,
  accountId: Repo.AccountId,
): AuthorHistory {
  return sql
    .exec<AuthorHistory>(
      "SELECT COUNT(*) AS pulls, COUNT(merged_at) AS mergedPulls FROM issues WHERE author_id = ? AND is_pull = 1",
      accountId,
    )
    .one();
}

/**
 * The issue `author` opened since a moment with this very title and body, the newest: what a program's
 * start whose answer was lost made. Looks through at most their newest 20 here.
 */
function selectOpenedSince(
  sql: SqlStorage,
  asked: {
    readonly author: Repo.AccountId;
    readonly title: string;
    readonly body: string;
    readonly since: number;
  },
): number | undefined {
  return sql
    .exec<{ number: number }>(
      "SELECT number FROM (SELECT number, is_pull, title, body, created_at FROM issues WHERE author_id = ? " +
        "ORDER BY number DESC LIMIT 20) WHERE is_pull = 0 AND created_at >= ? AND title = ? AND body = ? LIMIT 1",
      asked.author,
      asked.since,
      asked.title,
      asked.body,
    )
    .toArray()[0]?.number;
}

// ---- reactions ----

function selectReactionCounts(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  subjectId: number,
): Issues.ReactionCounts {
  const out = noReactions();
  const counts: Record<Issues.Reaction, number> = { ...out.counts };
  let total = 0;
  for (const row of sql
    .exec<{ content: string; n: number }>(
      "SELECT content, n FROM reaction_counts WHERE subject_kind = ? AND subject_id = ?",
      subject,
      subjectId,
    )
    .toArray()) {
    const content = Issues.REACTIONS.find((r) => r === row.content);
    if (content === undefined) continue;
    counts[content] = row.n;
    total += row.n;
  }
  return { total, counts };
}

/** One page of a subject's reactions, oldest first; `after` is the last `at` and account seen. */
/** A page of a subject's reactions, oldest first, and where the next resumes (null at the end). */
interface ReactionPage {
  readonly items: Issues.ReactionVal[];
  readonly next: string | null;
}

function selectReactions(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  subjectId: number,
  limit: number,
  after?: Issues.ReactionCursor,
  q: {
    readonly skip?: number | undefined;
    readonly content?: Issues.Reaction | undefined;
  } = {},
): ReactionPage {
  const a = after ?? { at: -1, account: -1, content: "" };
  // One reaction's people are a range of their own index; every reaction's, of the one by time.
  const rows = (
    q.content === undefined
      ? sql.exec<{ account: number; content: string; at: number }>(
          "SELECT account_id AS account, content, at FROM reactions INDEXED BY reactions_at " +
            "WHERE subject_kind = ? AND subject_id = ? AND (at, account_id, content) > (?, ?, ?) " +
            "ORDER BY at, account_id, content LIMIT ? OFFSET ?",
          subject,
          subjectId,
          a.at,
          a.account,
          a.content,
          limit + 1,
          q.skip ?? 0,
        )
      : sql.exec<{ account: number; content: string; at: number }>(
          "SELECT account_id AS account, content, at FROM reactions INDEXED BY reactions_by_content " +
            "WHERE subject_kind = ? AND subject_id = ? AND content = ? AND (at, account_id) > (?, ?) " +
            "ORDER BY at, account_id LIMIT ? OFFSET ?",
          subject,
          subjectId,
          q.content,
          a.at,
          a.account,
          limit + 1,
          q.skip ?? 0,
        )
  ).toArray();
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.flatMap((row) => {
      const content = Issues.REACTIONS.find((r) => r === row.content);
      return content === undefined
        ? []
        : [{ subject, subjectId, account: row.account, content, at: row.at }];
    }),
    next:
      rows.length > limit && last !== undefined
        ? String(last.at) + "." + String(last.account) + "." + last.content
        : null,
  };
}

/** The reactions `account` left on one subject: the viewer's own, which the page shows pressed. */
function selectOwnReactions(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  subjectId: number,
  account: Repo.AccountId,
): Issues.Reaction[] {
  return sql
    .exec<{ content: string }>(
      "SELECT content FROM reactions WHERE subject_kind = ? AND subject_id = ? AND account_id = ? " +
        "ORDER BY at",
      subject,
      subjectId,
      account,
    )
    .toArray()
    .flatMap((row) => Issues.REACTIONS.filter((r) => r === row.content));
}

/** Which of these issues and comments are shown here, and whether each is a pull request's. */
function selectReactable(
  sql: SqlStorage,
  subject: "issue" | "issue-comment",
  ids: readonly number[],
): { readonly id: number; readonly isPull: number }[] {
  if (ids.length === 0) return [];
  return sql
    .exec<{ id: number; isPull: number }>(
      subject === "issue"
        ? "SELECT number AS id, is_pull AS isPull FROM issues WHERE number IN (SELECT value FROM json_each(?)) " +
            "AND number NOT IN (SELECT number FROM issues_hidden)"
        : "SELECT c.comment_id AS id, i.is_pull AS isPull FROM issue_comments c JOIN issues i ON i.number = c.number " +
            "WHERE c.comment_id IN (SELECT value FROM json_each(?)) AND c.deleted_at IS NULL " +
            "AND c.number NOT IN (SELECT number FROM issues_hidden)",
      JSON.stringify(ids),
    )
    .toArray();
}

/**
 * Who reacted to each of `ids`: every reaction one has, with its first `most` people, until `all`
 * people are named: a reaction past those has fewer than `most`, or none.
 */
function selectReactors(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  ids: readonly number[],
  most: number,
  all: number,
): Issues.ReactorsVal[] {
  if (ids.length === 0 || most === 0) return [];
  let left = all;
  return sql
    .exec<{ id: number; content: string }>(
      "SELECT subject_id AS id, content FROM reaction_counts WHERE subject_kind = ? " +
        "AND subject_id IN (SELECT value FROM json_each(?)) AND n > 0",
      subject,
      JSON.stringify(ids),
    )
    .toArray()
    .flatMap((row) =>
      Issues.REACTIONS.filter((r) => r === row.content).map((content) => {
        const limit = Math.min(most, left);
        const people =
          limit === 0
            ? []
            : sql
                .exec<{ account: number; at: number }>(
                  "SELECT account_id AS account, at FROM reactions INDEXED BY reactions_by_content " +
                    "WHERE subject_kind = ? AND subject_id = ? AND content = ? ORDER BY at, account_id LIMIT ?",
                  subject,
                  row.id,
                  content,
                  limit,
                )
                .toArray();
        left -= people.length;
        return { subject, subjectId: row.id, content, people };
      }),
    );
}

/** The reactions `account` left on any of `ids`: a page's comments, in one read. */
function selectReacted(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  ids: readonly number[],
  account: Repo.AccountId,
): Issues.Reacted[] {
  if (ids.length === 0) return [];
  return sql
    .exec<{ id: number; content: string }>(
      "SELECT subject_id AS id, content FROM reactions WHERE subject_kind = ? " +
        "AND subject_id IN (SELECT value FROM json_each(?)) AND account_id = ?",
      subject,
      JSON.stringify(ids),
      account,
    )
    .toArray()
    .flatMap((row) =>
      Issues.REACTIONS.filter((r) => r === row.content).map((content) => ({
        subject,
        subjectId: row.id,
        content,
      })),
    );
}

/** Add a reaction; whether it's new (a repeat is no change). */
function insertReaction(
  sql: SqlStorage,
  reaction: Issues.ReactionVal,
): boolean {
  return (
    sql
      .exec(
        "INSERT OR IGNORE INTO reactions (subject_kind, subject_id, account_id, content, at) VALUES (?, ?, ?, ?, ?) RETURNING at",
        reaction.subject,
        reaction.subjectId,
        reaction.account,
        reaction.content,
        reaction.at,
      )
      .toArray().length > 0
  );
}

/** Remove a reaction; whether there was one. */
function deleteReaction(
  sql: SqlStorage,
  subject: Issues.ReactionSubject,
  subjectId: number,
  account: Repo.AccountId,
  content: Issues.Reaction,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM reactions WHERE subject_kind = ? AND subject_id = ? AND account_id = ? AND content = ? RETURNING at",
        subject,
        subjectId,
        account,
        content,
      )
      .toArray().length > 0
  );
}

// ---- the timeline ----

function insertEvent(
  sql: SqlStorage,
  number: number,
  actor: Repo.Actor | null,
  data: Issues.EventData,
  at: Repo.Millis,
): number {
  return sql
    .exec<{ eventId: number }>(
      "INSERT INTO issue_events (number, event, actor_id, actor_owner_id, actor_via, actor_via_app, at, data) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING event_id AS eventId",
      number,
      data.event,
      actor?.accountId ?? null,
      actor?.ownerId ?? null,
      actor?.via ?? null,
      actor?.viaApp ?? null,
      at,
      JSON.stringify(data),
    )
    .one().eventId;
}

/**
 * Whether issue `number` already records a cross-reference from that source: a seek on
 * issue_events_xref, whose expressions this query repeats exactly.
 */
function hasCrossReference(
  sql: SqlStorage,
  number: number,
  sourceRepoId: number,
  sourceNumber: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_events WHERE event = 'cross-referenced' AND number = ? " +
          "AND json_extract(data, '$.sourceRepoId') = ? AND json_extract(data, '$.sourceNumber') = ? LIMIT 1",
        number,
        sourceRepoId,
        sourceNumber,
      )
      .toArray().length > 0
  );
}

/**
 * The text by which `sourceNumber` in `sourceRepoId` first named issue `number` (the comment, or null
 * for its body): the one its line was told from. Undefined when it never named it here. A source in
 * another repository is recorded without it, so it's null.
 */
function selectCrossReferenceText(
  sql: SqlStorage,
  number: number,
  sourceRepoId: number,
  sourceNumber: number,
): number | null | undefined {
  const [row] = sql
    .exec<{ commentId: number | null }>(
      "SELECT json_extract(data, '$.sourceComment') AS commentId FROM issue_events WHERE event = 'cross-referenced' " +
        "AND number = ? AND json_extract(data, '$.sourceRepoId') = ? AND json_extract(data, '$.sourceNumber') = ? LIMIT 1",
      number,
      sourceRepoId,
      sourceNumber,
    )
    .toArray();
  return row === undefined ? undefined : (row.commentId ?? null);
}

/** One page of an issue's timeline events, oldest first by when each happened, after event `after`. */
function selectEvents(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: number,
  limit: number,
  skip = 0,
): Repo.Page<Issues.EventVal> {
  const rows = sql
    .exec<EventRow>(
      "SELECT " +
        EVENT_COLUMNS +
        " FROM issue_events WHERE number = ?1 " +
        // Added only for a later page, as in selectComments.
        (after === 0
          ? ""
          : "AND (at, event_id) > (COALESCE((SELECT at FROM issue_events WHERE event_id = ?2), 0), ?2) ") +
        "ORDER BY at, event_id LIMIT ?3 OFFSET ?4",
      number,
      after,
      limit + 1,
      skip,
    )
    .toArray();
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => fromEventRow(sql, repoId, row)),
    next:
      rows.length > limit ? String(page[page.length - 1]?.eventId ?? 0) : null,
  };
}

// ---- the timeline window ----

/** A timeline item's place in the order (at, kind, id): its time, its kind and its id. */
type TimelineKey = {
  readonly at: number;
  readonly kind: "comment" | "event";
  readonly id: number;
};

const KEY_COLUMNS =
  "SELECT 'comment' AS kind, comment_id AS id, created_at AS at FROM issue_comments WHERE number = ?1 AND deleted_at IS NULL";
const EVENT_KEY_COLUMNS =
  "SELECT 'event' AS kind, event_id AS id, at FROM issue_events WHERE number = ?1";

/**
 * The first `limit` items of an issue's timeline from one end (oldest first, or newest first when
 * `newest`), skipping `skip`: each kind is one walk of its timeline index (migration 4) for at most
 * skip + limit rows, and only those are merged in time order (at, kind, id). The head and the tail
 * read about 2 × limit rows however long the timeline is; `skip` is only the older offset slice's.
 */
function timelineKeys(
  sql: SqlStorage,
  number: number,
  skip: number,
  limit: number,
  newest: boolean,
): TimelineKey[] {
  if (limit <= 0) return [];
  const d = newest ? " DESC" : "";
  return sql
    .exec<TimelineKey>(
      "SELECT kind, id, at FROM (" +
        `SELECT * FROM (${KEY_COLUMNS} ORDER BY created_at${d}, comment_id${d} LIMIT ?2) ` +
        `UNION ALL SELECT * FROM (${EVENT_KEY_COLUMNS} ORDER BY at${d}, event_id${d} LIMIT ?2)` +
        `) ORDER BY at${d}, kind${d}, id${d} LIMIT ?3 OFFSET ?4`,
      number,
      skip + limit,
      limit,
      skip,
    )
    .toArray();
}

/**
 * The first `limit` items after `after` (null: from the start), oldest first: each kind seeks its
 * timeline index to the key and walks at most `limit` rows, so a page reads about 2 × limit rows
 * wherever it is. 'comment' sorts before 'event' at one time, so after a comment the events at its
 * time all follow, and after an event no comment at its time does.
 */
function timelineKeysAfter(
  sql: SqlStorage,
  number: number,
  after: TimelineKey | null,
  limit: number,
): TimelineKey[] {
  if (limit <= 0) return [];
  const at = after?.at ?? -1;
  const commentId =
    after === null
      ? -1
      : after.kind === "comment"
        ? after.id
        : Number.MAX_SAFE_INTEGER;
  const eventId = after === null ? -1 : after.kind === "event" ? after.id : -1;
  return sql
    .exec<TimelineKey>(
      "SELECT kind, id, at FROM (" +
        `SELECT * FROM (${KEY_COLUMNS} AND (created_at, comment_id) > (?2, ?3) ORDER BY created_at, comment_id LIMIT ?5) ` +
        `UNION ALL SELECT * FROM (${EVENT_KEY_COLUMNS} AND (at, event_id) > (?2, ?4) ORDER BY at, event_id LIMIT ?5)` +
        ") ORDER BY at, kind, id LIMIT ?5",
      number,
      at,
      commentId,
      eventId,
      limit,
    )
    .toArray();
}

/** Before every item: (0, comment, 0) sorts ahead of any comment or event written since 1970. */
const START: TimelineKey = { at: 0, kind: "comment", id: 0 };

/** Whether key `a` comes before key `b` in the timeline's order. */
function before(a: TimelineKey, b: TimelineKey): boolean {
  if (a.at !== b.at) return a.at < b.at;
  if (a.kind !== b.kind) return a.kind < b.kind;
  return a.id < b.id;
}

/** How many live comments and events an issue's timeline holds: two counts over its indexes. */
function countTimeline(sql: SqlStorage, number: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT (SELECT COUNT(*) FROM issue_comments WHERE number = ?1 AND deleted_at IS NULL) + " +
        "(SELECT COUNT(*) FROM issue_events WHERE number = ?1) AS n",
      number,
    )
    .one().n;
}

/** How many of an issue's events after a time are looked through for reviews. */
const FRESH_EVENTS = 1000;

/**
 * What others than `reader` wrote on an issue after `since`: live comments and, on a pull request, reviews, with
 * the first one's key; undefined when there's nothing. Each seeks its timeline index to `since` and walks only
 * what came after, at most FRESH_MOST comments and FRESH_EVENTS events.
 */
function selectFresh(
  sql: SqlStorage,
  number: number,
  since: number,
  reader: number,
  isPull: boolean,
): {
  readonly comments: number;
  readonly reviews: number;
  readonly first: TimelineKey;
} | null {
  const comments = sql
    .exec<TimelineKey>(
      KEY_COLUMNS +
        " AND created_at > ?2 AND author_id <> ?3 ORDER BY created_at, comment_id LIMIT ?4",
      number,
      since,
      reader,
      Issues.FRESH_MOST,
    )
    .toArray();
  const reviews = !isPull
    ? []
    : sql
        .exec<TimelineKey>(
          "SELECT 'event' AS kind, event_id AS id, at FROM (" +
            "SELECT event_id, at, event, actor_id FROM issue_events WHERE number = ?1 AND at > ?2 ORDER BY at, event_id LIMIT ?4" +
            ") WHERE event = 'reviewed' AND actor_id IS NOT ?3 ORDER BY at, event_id",
          number,
          since,
          reader,
          FRESH_EVENTS,
        )
        .toArray();
  const [comment] = comments;
  const [review] = reviews;
  const first =
    comment === undefined || (review !== undefined && before(review, comment))
      ? review
      : comment;
  return first === undefined
    ? null
    : { comments: comments.length, reviews: reviews.length, first };
}

/** How many items come before `key` in an issue's timeline, of `total`: only what's from it on is counted. */
function countBefore(
  sql: SqlStorage,
  number: number,
  key: TimelineKey,
  total: number,
): number {
  // At one time comments sort before events, so an event's equals leave out the comments at its time.
  const comment = key.kind === "comment" ? key.id : Number.MAX_SAFE_INTEGER;
  const event = key.kind === "event" ? key.id : 0;
  return (
    total -
    sql
      .exec<{ n: number }>(
        "SELECT (SELECT COUNT(*) FROM issue_comments WHERE number = ?1 AND deleted_at IS NULL AND (created_at, comment_id) >= (?2, ?3)) + " +
          "(SELECT COUNT(*) FROM issue_events WHERE number = ?1 AND (at, event_id) >= (?2, ?4)) AS n",
        number,
        key.at,
        comment,
        event,
      )
      .one().n
  );
}

/** The wire form of a cursor: `<at>.<c|e>.<id>.<offset>`. */
function timelineCursor(key: TimelineKey, offset: number): string {
  return (
    String(key.at) +
    "." +
    (key.kind === "comment" ? "c" : "e") +
    "." +
    String(key.id) +
    "." +
    String(offset)
  );
}

/** An item's weight against a read's byte budget: a comment's body, an event's facts. */
function timelineSize(item: Issues.TimelineItem): number {
  return item.kind === "comment"
    ? item.comment.body.length
    : JSON.stringify(item.event.data).length;
}

/** A timeline item read by its key; undefined when it isn't there. */
function timelineItem(
  sql: SqlStorage,
  repoId: number,
  key: TimelineKey,
): Issues.TimelineItem | undefined {
  if (key.kind === "comment") {
    const comment = selectComment(sql, repoId, key.id);
    return comment === undefined ? undefined : { kind: "comment", comment };
  }
  const event = selectEvent(sql, repoId, key.id);
  return event === undefined ? undefined : { kind: "event", event };
}

/** An item read, with its key. */
type Keyed = {
  readonly key: TimelineKey;
  readonly item: Issues.TimelineItem;
};

/**
 * Items read in key order while they fit `budget` (the first always does when `first`): what fit,
 * with their keys. A read stops at the first that doesn't, so what it returns is contiguous.
 */
function readWithin(
  sql: SqlStorage,
  repoId: number,
  keys: readonly TimelineKey[],
  budget: { left: number },
  first: boolean,
): Keyed[] {
  const out: Keyed[] = [];
  for (const key of keys) {
    const item = timelineItem(sql, repoId, key);
    if (item === undefined) continue;
    const size = timelineSize(item);
    if (size > budget.left && !(first && out.length === 0)) break;
    budget.left -= size;
    out.push({ key, item });
  }
  return out;
}

const itemsOf = (read: readonly Keyed[]): Issues.TimelineItem[] =>
  read.map((r) => r.item);

/**
 * GET /issues/:n/timeline's page: items after `after` (null: from the start), at most `limit`,
 * while they fit `maxBytes` (the first always does). About 2 × limit rows wherever the page is;
 * `next` is a cursor after the last item returned.
 */
function selectTimeline(
  sql: SqlStorage,
  repoId: number,
  number: number,
  after: Issues.TimelineCursor | null,
  limit: number,
  maxBytes: number = Issues.TIMELINE_BYTES,
): Repo.Page<Issues.TimelineItem> {
  const keys = timelineKeysAfter(sql, number, after, limit + 1);
  const read = readWithin(
    sql,
    repoId,
    keys.slice(0, limit),
    { left: maxBytes },
    true,
  );
  const last = read.at(-1);
  return {
    items: itemsOf(read),
    next:
      keys.length > read.length && last !== undefined
        ? timelineCursor(last.key, (after?.offset ?? 0) + read.length)
        : null,
  };
}

/** What a timeline event says, as it was written: one row by key, with no source read for it. */
function selectEventData(
  sql: SqlStorage,
  eventId: number,
): Issues.EventData | undefined {
  const row = sql
    .exec<{ data: string }>(
      "SELECT data FROM issue_events WHERE event_id = ?",
      eventId,
    )
    .toArray()[0];
  return row === undefined ? undefined : eventData(row.data);
}

function selectEvent(
  sql: SqlStorage,
  repoId: number,
  eventId: number,
): Issues.EventVal | undefined {
  const row = sql
    .exec<EventRow>(
      "SELECT " + EVENT_COLUMNS + " FROM issue_events WHERE event_id = ?",
      eventId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromEventRow(sql, repoId, row);
}

/**
 * Where a window's slice starts: after a cursor (`timelineAfter`), at an offset (`timelineFrom`), or at the first
 * item that's new to the reader (`since`), where the head and the tail don't show it all.
 */
type SliceFrom =
  | { readonly new: TimelineKey }
  | { readonly after: Issues.TimelineCursor }
  | { readonly offset: number };

/**
 * The slice to read for `asked`: from the first new item as a cursor just before it, and none where the tail
 * holds it, since everything from there on is shown already.
 */
function sliceFor(
  sql: SqlStorage,
  number: number,
  asked: SliceFrom | undefined,
  total: number,
  tailFrom: number,
): Exclude<SliceFrom, { readonly new: TimelineKey }> | undefined {
  if (asked === undefined || !("new" in asked)) return asked;
  const offset = countBefore(sql, number, asked.new, total);
  return offset >= tailFrom
    ? undefined
    : { after: { ...asked.new, id: asked.new.id - 1, offset } };
}

/**
 * An issue's timeline window: the head, the tail, and a middle slice when asked. The slice lies
 * between the head and the tail; an empty one is still a slice.
 *
 * Bounded twice: at most TIMELINE_HEAD + TIMELINE_TAIL + TIMELINE_SLICE items, and their bodies
 * within `maxBytes` (TIMELINE_BYTES). The budget goes to the tail first (the newest, what a reader
 * came for), then the head, then the slice; each part that runs out ends early, so the tail starts
 * later (`tailFrom`), the head is shorter, or the slice is, and the gap between them is what a page
 * loads next (`headNext`, the slice's `next`). The tail always holds its newest item, and a slice
 * its first. Rows: the two ends and a slice after a cursor each read about twice their length,
 * wherever they are; only the total counts the whole (two index counts), and an offset slice
 * (`timelineFrom`) walks its offset.
 */
function selectTimelineWindow(
  sql: SqlStorage,
  repoId: number,
  number: number,
  asked: SliceFrom | undefined,
  maxBytes: number = Issues.TIMELINE_BYTES,
): Issues.TimelineWindow {
  const total = countTimeline(sql, number);
  const headCount = Math.min(total, Issues.TIMELINE_HEAD);
  const nominalTail = Math.max(headCount, total - Issues.TIMELINE_TAIL);
  const budget = { left: maxBytes };
  // Newest first, so a cut keeps the newest; then back in time order.
  const tail = readWithin(
    sql,
    repoId,
    timelineKeys(sql, number, 0, total - nominalTail, true),
    budget,
    true,
  ).reverse();
  const tailFrom = total - tail.length;
  const tailKey = tail[0]?.key;
  const head = readWithin(
    sql,
    repoId,
    timelineKeysAfter(sql, number, null, Math.min(headCount, tailFrom)),
    budget,
    false,
  );
  // The head's last key, or the start of the timeline (before any item) when the head is empty.
  const headEnd = head.at(-1)?.key ?? START;
  /** A cursor after `last`, `end` items in; null when that's the tail's start. */
  const gapAfter = (last: TimelineKey, end: number): string | null =>
    end >= tailFrom ? null : timelineCursor(last, end);
  let middle: Issues.TimelineWindow["middle"] = null;
  const slice = sliceFor(sql, number, asked, total, tailFrom);
  if (slice !== undefined) {
    let start: number;
    let from: TimelineKey;
    let keys: TimelineKey[];
    if ("after" in slice) {
      // Never before the head's end: a cursor from an older read can't repeat what the head shows.
      const a = slice.after;
      const atHead = a.offset < head.length || !before(headEnd, a);
      from = atHead ? headEnd : a;
      start = atHead ? head.length : Math.min(a.offset, tailFrom);
      keys = timelineKeysAfter(sql, number, from, Issues.TIMELINE_SLICE).filter(
        (k) => tailKey === undefined || before(k, tailKey),
      );
    } else {
      start = Math.min(Math.max(slice.offset, head.length), tailFrom);
      const end = Math.min(start + Issues.TIMELINE_SLICE, tailFrom);
      keys = timelineKeys(sql, number, start, end - start, false);
      from = headEnd;
    }
    // A slice asked for always makes progress, however much the tail and head took.
    const read = readWithin(sql, repoId, keys, budget, true);
    middle = {
      from: start,
      items: itemsOf(read),
      next: gapAfter(read.at(-1)?.key ?? from, start + read.length),
    };
  }
  return {
    total,
    head: itemsOf(head),
    headNext: gapAfter(headEnd, head.length),
    middle,
    tailFrom,
    tail: itemsOf(tail),
  };
}

// ---- pickers ----

/** The first `limit` live labels whose name contains `q` (any case), and how many match in all. */
function selectLabelPicker(
  sql: SqlStorage,
  repoId: number,
  q: string,
  limit: number,
): Issues.Picker<Issues.LabelVal> {
  const filter =
    " FROM labels l WHERE l.deleted_at IS NULL AND instr(lower(l.name), lower(?)) > 0";
  return {
    items: sql
      .exec<LabelRow>(
        "SELECT " + LABEL_COLUMNS + filter + " ORDER BY l.name LIMIT ?",
        q,
        limit,
      )
      .toArray()
      .map((row) => fromLabelRow(repoId, row)),
    total: sql.exec<{ n: number }>("SELECT COUNT(*) AS n" + filter, q).one().n,
  };
}

/**
 * The first `limit` milestones in `state` whose title contains `q`, and the total: open before
 * closed, then soonest due first.
 */
function selectMilestonePicker(
  sql: SqlStorage,
  repoId: number,
  q: string,
  state: "open" | "closed" | "all",
  limit: number,
): Issues.Picker<Issues.MilestoneVal> {
  const filter =
    " FROM milestones m WHERE m.deleted_at IS NULL" +
    (state === "all" ? "" : " AND m.state = '" + state + "'") +
    " AND instr(lower(m.title), lower(?)) > 0";
  // Every match's order, sorted here rather than in a temporary b-tree; then the first `limit` whole.
  const matched = sql
    .exec<{ number: number; state: string; dueOn: number | null }>(
      "SELECT m.number, m.state, m.due_on AS dueOn" + filter,
      q,
    )
    .toArray()
    .sort(pickerOrder);
  const first = matched.slice(0, limit).map((m) => m.number);
  const rows = new Map(
    sql
      .exec<MilestoneRow>(
        "SELECT " +
          MILESTONE_COLUMNS +
          " FROM milestones m WHERE m.number IN (SELECT value FROM json_each(?))",
        JSON.stringify(first),
      )
      .toArray()
      .map((row) => [row.number, row]),
  );
  return {
    items: first.flatMap((n) => {
      const row = rows.get(n);
      return row === undefined ? [] : [fromMilestoneRow(repoId, row)];
    }),
    total: matched.length,
  };
}

/** The picker's order: open before closed, then soonest due first, those with no due date last. */
function pickerOrder(
  a: {
    readonly number: number;
    readonly state: string;
    readonly dueOn: number | null;
  },
  b: {
    readonly number: number;
    readonly state: string;
    readonly dueOn: number | null;
  },
): number {
  const open = Number(a.state !== "open") - Number(b.state !== "open");
  if (open !== 0) return open;
  if (a.dueOn !== b.dueOn) {
    if (a.dueOn === null) return 1;
    if (b.dueOn === null) return -1;
    return a.dueOn - b.dueOn;
  }
  return a.number - b.number;
}

// ---- the retention sweep's mark ----

/** Set the sweep's mark to `due` if it's unset; whether it was (the caller then enqueues issues/sweep). */
function armSweep(sql: SqlStorage, due: number): boolean {
  return (
    sql
      .exec(
        "UPDATE issues_sweep SET due = ? WHERE one = 1 AND due IS NULL RETURNING due",
        due,
      )
      .toArray().length > 0
  );
}

/** Set the mark to the next due time, or clear it (null). */
function setSweepDue(sql: SqlStorage, due: number | null): void {
  sql
    .exec("UPDATE issues_sweep SET due = ? WHERE one = 1 RETURNING due", due)
    .toArray();
}

/** A version's `kept_until` that never comes: an imported body's, kept for good. */
const KEPT_FOR_GOOD = Number.MAX_SAFE_INTEGER;

/**
 * When the next kept version expires, or null. Every tombstone has a version of the same time, so
 * this is when the next tombstone is due too. A version kept for good is never due.
 */
function selectNextSweepDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>(
      "SELECT MIN(kept_until) AS due FROM issues_versions WHERE kept_until < ?",
      KEPT_FOR_GOOD,
    )
    .one().due;
}

// ---- deleted issues (githost#551) ----

/** A deleted issue: hidden, restorable until `purgeAt`, or purged (`purgedAt`), its number kept. */
type HiddenRow = {
  readonly number: number;
  readonly hiddenAt: number;
  readonly hiddenBy: number;
  readonly hiddenByOwner: number | null;
  readonly purgeAt: number | null;
  readonly purgedAt: number | null;
};

/** The issues table's columns, from the table itself, so a column added later moves with the row. */
function issueColumns(sql: SqlStorage): readonly string[] {
  return sql
    .exec<{ name: string }>("SELECT name FROM pragma_table_info('issues')")
    .toArray()
    .map((c) => c.name);
}

/** When issue `number` was made, deleted (while it's kept) or not; undefined: there's none. */
function selectCreatedAt(sql: SqlStorage, number: number): number | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT created_at AS at FROM issues WHERE number = ?1 " +
        "UNION ALL SELECT json_extract(row, '$.created_at') FROM issues_hidden WHERE number = ?1 LIMIT 1",
      number,
    )
    .toArray()[0]?.at;
}

/** The deleted issue `number`, if it is one. */
function selectHidden(sql: SqlStorage, number: number): HiddenRow | undefined {
  return sql
    .exec<HiddenRow>(
      "SELECT number, hidden_at AS hiddenAt, hidden_by AS hiddenBy, hidden_by_owner AS hiddenByOwner, " +
        "purge_at AS purgeAt, purged_at AS purgedAt FROM issues_hidden WHERE number = ?",
      number,
    )
    .toArray()[0];
}

/** The parent a deleted issue had, from the row kept for a restore; null when it had none, or is purged. */
function selectHiddenParent(sql: SqlStorage, number: number): number | null {
  return (
    sql
      .exec<{ parent: number | null }>(
        "SELECT json_extract(row, '$.parent') AS parent FROM issues_hidden WHERE number = ?",
        number,
      )
      .toArray()[0]?.parent ?? null
  );
}

/**
 * Hide issue `number`: its row moves to issues_hidden (the count triggers take it off), and a parent
 * stops counting it among its sub-issues. Whether it was there to hide.
 */
function hideIssue(
  sql: SqlStorage,
  number: number,
  by: { readonly accountId: number; readonly ownerId: number | null },
  now: number,
  purgeAt: number,
): boolean {
  const columns = issueColumns(sql)
    .map((c) => "'" + c + "', " + c)
    .join(", ");
  const row = sql
    .exec<{ row: string; parent: number | null; state: string }>(
      "SELECT json_object(" +
        columns +
        ") AS row, parent, state FROM issues WHERE number = ? AND is_pull = 0",
      number,
    )
    .toArray()[0];
  if (row === undefined) return false;
  if (row.parent !== null)
    sql
      .exec(
        "UPDATE issues SET sub_total = sub_total - 1, sub_closed = sub_closed - ? WHERE number = ? RETURNING number",
        row.state === "closed" ? 1 : 0,
        row.parent,
      )
      .toArray();
  sql
    .exec(
      "INSERT INTO issues_hidden (number, row, hidden_at, hidden_by, hidden_by_owner, purge_at) " +
        "VALUES (?, ?, ?, ?, ?, ?) RETURNING number",
      number,
      row.row,
      now,
      by.accountId,
      by.ownerId,
      purgeAt,
    )
    .toArray();
  sql
    .exec("DELETE FROM issues WHERE number = ? RETURNING number", number)
    .toArray();
  countAround(sql, number, row.state === "open", -1);
  return true;
}

/**
 * The issues here that `number` blocks or is blocked by count it, open or not, in (1) or out (-1): at
 * most MAX_DEPENDENCIES each way. The links stay, so one that's back is counted again.
 */
function countAround(
  sql: SqlStorage,
  number: number,
  open: boolean,
  delta: 1 | -1,
): void {
  for (const [count, link] of [
    ["blocked_by", "SELECT blocked FROM issue_dependencies WHERE blocking"],
    ["blocking", "SELECT blocking FROM issue_dependencies WHERE blocked"],
  ] as const)
    sql
      .exec(
        `UPDATE issues SET ${count}_total = ${count}_total + ?1, ${count}_open = ${count}_open + ?2 ` +
          `WHERE number IN (${link} = ?3) RETURNING number`,
        delta,
        open ? delta : 0,
        number,
      )
      .toArray();
}

/**
 * What issue `number`, back now, blocks and is blocked by, counted from its links as they stand: what's
 * at their other ends may have closed, or been deleted, while it was away.
 */
function recount(sql: SqlStorage, number: number): void {
  const ends = (own: string, other: string, side: string, only: string) =>
    `(SELECT COUNT(*) FROM issue_dependencies d CROSS JOIN issues o ON o.number = d.${other} ` +
    `WHERE d.${own} = ?1${only === "" ? "" : " AND o.state = 'open'"}) + ` +
    `(SELECT COUNT(*) FROM issue_dependencies_elsewhere e WHERE e.number = ?1 AND e.side = '${side}'${only})`;
  const counts = (["blocked_by", "blocking"] as const).flatMap((side) => {
    const [own, other] =
      side === "blocked_by" ? ["blocked", "blocking"] : ["blocking", "blocked"];
    return [
      `${side}_total = ${ends(own, other, side, "")}`,
      `${side}_open = ${ends(own, other, side, " AND e.open = 1")}`,
    ];
  });
  sql
    .exec(
      `UPDATE issues SET ${counts.join(", ")} WHERE number = ?1 RETURNING number`,
      number,
    )
    .toArray();
}

/** The open issues here that `number` blocks and nothing open blocks: at most MAX_DEPENDENCIES. */
function selectUnblockedBy(sql: SqlStorage, number: number): number[] {
  return sql
    .exec<{ number: number }>(
      "SELECT i.number FROM issue_dependencies d CROSS JOIN issues i ON i.number = d.blocked " +
        "WHERE d.blocking = ? AND i.state = 'open' AND i.blocked_by_open = 0 ORDER BY i.number",
      number,
    )
    .toArray()
    .map((r) => r.number);
}

/** Whether issue `number` has a dependency, here or elsewhere: a seek in each index. */
function hasDependencies(sql: SqlStorage, number: number): boolean {
  return (
    hasDependenciesAway(sql, number) ||
    sql
      .exec(
        "SELECT 1 WHERE EXISTS (SELECT 1 FROM issue_dependencies WHERE blocked = ?1) " +
          "OR EXISTS (SELECT 1 FROM issue_dependencies WHERE blocking = ?1)",
        number,
      )
      .toArray().length > 0
  );
}

/**
 * Bring hidden issue `number` back as it was, its parent counting it again if it's still there.
 * Whether it could be (hidden and not yet purged).
 */
function restoreIssue(sql: SqlStorage, number: number): boolean {
  const kept = sql
    .exec<{ row: string | null }>(
      "DELETE FROM issues_hidden WHERE number = ? AND row IS NOT NULL RETURNING row",
      number,
    )
    .toArray()[0];
  if (kept?.row === undefined || kept.row === null) return false;
  // Only the columns the row kept: one a later migration added takes its default (the row was
  // hidden before it), rather than an explicit NULL.
  const keys: unknown = JSON.parse(kept.row);
  const columns = issueColumns(sql).filter(
    (c) => typeof keys === "object" && keys !== null && c in keys,
  );
  sql
    .exec(
      "INSERT INTO issues (" +
        columns.join(", ") +
        ") SELECT " +
        columns.map((c) => "json_extract(?1, '$." + c + "')").join(", ") +
        " RETURNING number",
      kept.row,
    )
    .toArray();
  sql
    .exec(
      "UPDATE issues SET sub_total = sub_total + 1, sub_closed = sub_closed + (CASE WHEN c.state = 'closed' THEN 1 ELSE 0 END) " +
        "FROM (SELECT parent, state FROM issues WHERE number = ?) c WHERE issues.number = c.parent RETURNING issues.number",
      number,
    )
    .toArray();
  countAround(sql, number, selectIssueRow(sql, number)?.state === "open", 1);
  recount(sql, number);
  return true;
}

/** Purge hidden issue `number` when the sweep next runs: a person asked for it to go now. */
function purgeSoon(sql: SqlStorage, number: number, now: number): boolean {
  return (
    sql
      .exec(
        "UPDATE issues_hidden SET purge_at = ? WHERE number = ? AND row IS NOT NULL RETURNING number",
        now,
        number,
      )
      .toArray().length > 0
  );
}

/** When the next hidden issue is due to be purged, or null. */
function selectNextPurgeDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ due: number | null }>(
      "SELECT MIN(purge_at) AS due FROM issues_hidden WHERE purge_at IS NOT NULL",
    )
    .one().due;
}

/** One page of a due hidden issue's purge: the rows removed, the versions' bytes, and the issue if it's done. */
interface PurgeStep {
  readonly rows: number;
  readonly bytes: number;
  readonly purged: number | null;
  readonly more: boolean;
}

/**
 * Purge one page of the first hidden issue due by `now`: its comments (with their reactions and
 * versions), then its own reactions, versions, events, labels, assignees, mentions, subscriptions and
 * links, at most `page` rows of a kind a step. When nothing is left, its row keeps only that it was
 * deleted, so the number answers 410 and stays taken.
 */
function purgeHiddenStep(
  sql: SqlStorage,
  now: number,
  page: number,
): PurgeStep {
  const due = sql
    .exec<{ number: number }>(
      "SELECT number FROM issues_hidden WHERE purge_at IS NOT NULL AND purge_at <= ? ORDER BY purge_at LIMIT 1",
      now,
    )
    .toArray()[0];
  if (due === undefined)
    return { rows: 0, bytes: 0, purged: null, more: false };
  const n = due.number;
  const comments = sql
    .exec<{ id: number }>(
      "SELECT comment_id AS id FROM issue_comments WHERE number = ? LIMIT ?",
      n,
      page,
    )
    .toArray()
    .map((r) => r.id);
  if (comments.length > 0) {
    const ids = JSON.stringify(comments);
    if (purgeReactions(sql, "issue-comment", comments, page))
      return { rows: page, bytes: 0, purged: null, more: true };
    const bytes = dropVersions(
      sql,
      "SELECT 'comment/' || value FROM json_each(?)",
      ids,
    );
    const gone = sql
      .exec(
        "DELETE FROM issue_comments WHERE comment_id IN (SELECT value FROM json_each(?)) RETURNING comment_id",
        ids,
      )
      .toArray().length;
    return { rows: gone, bytes, purged: null, more: true };
  }
  const issue = sql
    .exec(
      "DELETE FROM reactions WHERE (subject_kind, subject_id, account_id, content) IN (" +
        "SELECT subject_kind, subject_id, account_id, content FROM reactions WHERE subject_kind = 'issue' AND subject_id = ? LIMIT ?) RETURNING subject_id",
      n,
      page,
    )
    .toArray().length;
  if (issue > 0) return { rows: issue, bytes: 0, purged: null, more: true };
  const prefix = "issue/" + String(n) + "/";
  const bytes = sql
    .exec<{ bytes: number }>(
      "DELETE FROM issues_versions WHERE (thing_id, version) IN (SELECT thing_id, version FROM issues_versions " +
        "WHERE thing_id >= ? AND thing_id < ? LIMIT ?) RETURNING bytes",
      prefix,
      prefix.slice(0, -1) + "0",
      page,
    )
    .toArray();
  if (bytes.length > 0)
    return {
      rows: bytes.length,
      bytes: bytes.reduce((sum, b) => sum + b.bytes, 0),
      purged: null,
      more: true,
    };
  for (const statement of [
    "DELETE FROM issue_events WHERE event_id IN (SELECT event_id FROM issue_events WHERE number = ?1 LIMIT ?2) RETURNING event_id",
    "DELETE FROM issue_labels WHERE (number, label_id) IN (SELECT number, label_id FROM issue_labels WHERE number = ?1 LIMIT ?2) RETURNING number",
    "DELETE FROM issue_assignees WHERE (number, account_id) IN (SELECT number, account_id FROM issue_assignees WHERE number = ?1 LIMIT ?2) RETURNING number",
    "DELETE FROM issue_mentions WHERE (number, account_id) IN (SELECT number, account_id FROM issue_mentions WHERE number = ?1 LIMIT ?2) RETURNING number",
    "DELETE FROM issue_asks WHERE (number, asker_id, account_id) IN (SELECT number, asker_id, account_id FROM issue_asks WHERE number = ?1 LIMIT ?2) RETURNING number",
    "DELETE FROM issue_subscriptions WHERE (number, account_id) IN (SELECT number, account_id FROM issue_subscriptions WHERE number = ?1 LIMIT ?2) RETURNING number",
    "UPDATE issues SET parent = NULL, sub_position = NULL WHERE number IN (SELECT number FROM issues WHERE parent = ?1 LIMIT ?2) RETURNING number",
    // Its links here count for nobody already (countAround). Those elsewhere drop once it's done (issues-deps-away.ts stateStep).
    "DELETE FROM issue_dependencies WHERE (blocked, blocking) IN (SELECT blocked, blocking FROM issue_dependencies WHERE blocked = ?1 LIMIT ?2) RETURNING blocked",
    "DELETE FROM issue_dependencies WHERE (blocked, blocking) IN (SELECT blocked, blocking FROM issue_dependencies WHERE blocking = ?1 LIMIT ?2) RETURNING blocked",
  ]) {
    const rows = sql.exec(statement, n, page).toArray().length;
    if (rows > 0) return { rows, bytes: 0, purged: null, more: true };
  }
  // What the workflow runs it started kept of it.
  const runs =
    CiRunsSql.forgetIssue(sql, n, page) +
    CiDispatchSql.forgetIssue(sql, n, page);
  if (runs > 0) return { rows: runs, bytes: 0, purged: null, more: true };
  sql
    .exec(
      "UPDATE issues_hidden SET row = NULL, purge_at = NULL, purged_at = ? WHERE number = ? RETURNING number",
      now,
      n,
    )
    .toArray();
  return {
    rows: 1,
    bytes: 0,
    purged: n,
    more: selectNextPurgeDue(sql) !== null,
  };
}

/** Delete the versions of the things `select` names (one json argument), and their bytes. */
function dropVersions(sql: SqlStorage, select: string, arg: string): number {
  return sql
    .exec<{ bytes: number }>(
      "DELETE FROM issues_versions WHERE thing_id IN (" +
        select +
        ") RETURNING bytes",
      arg,
    )
    .toArray()
    .reduce((sum, b) => sum + b.bytes, 0);
}

export type {
  HiddenRow,
  PurgeStep,
  DependencyAway,
  Assigned,
  SliceFrom,
  ClosingRange,
  ClosingRow,
  IssueRow,
  IssueInsert as Insert,
  IssueUpdate as Update,
  LabelRow,
  MilestoneRow,
  CommentRow,
  CommentInsert,
};
// ---- closing ranges (issues-closing.ts) ----

/** A range of the default branch's commits, read for what they close. */
interface ClosingRange {
  /** Its row: null until something of it has to be kept. */
  readonly id: number | null;
  /** The act that moved the branch (acts). */
  readonly act: Acts.Id;
  readonly old: string;
  readonly new: string;
  /** Where its page walks from (JSON commit ids): null, `new`. */
  readonly start: string | null;
  /** The page's oldest commits handled already. */
  readonly done: number;
}

type ClosingRow = {
  readonly id: number;
  readonly act: Acts.Id;
  readonly old: string;
  readonly new: string;
  readonly start: string | null;
  readonly done: number;
};

/** Keep a range: its id. */
function insertClosing(
  sql: SqlStorage,
  range: Pick<ClosingRange, "act" | "old" | "new">,
): number {
  const by = Acts.actorOf(ActsSql.select(sql, range.act));
  return sql
    .exec<{ id: number }>(
      "INSERT INTO issue_closing (actor_id, actor_owner_id, act, old, new) VALUES (?, ?, ?, ?, ?) RETURNING id",
      by?.accountId ?? null,
      by?.ownerId ?? null,
      range.act,
      range.old,
      range.new,
    )
    .one().id;
}

function selectClosing(sql: SqlStorage, id: number): ClosingRow | undefined {
  return sql
    .exec<ClosingRow>(
      "SELECT id, act, old, new, start, done FROM issue_closing WHERE id = ?",
      id,
    )
    .toArray()[0];
}

/** The next page walks from `start` (JSON commit ids); a read succeeded. */
function pageClosing(sql: SqlStorage, id: number, start: string): void {
  sql.exec(
    "UPDATE issue_closing SET start = ?, done = 0, attempts = 0, failing_since = NULL WHERE id = ?",
    start,
    id,
  );
}

/** The current page handled through its `done` oldest commits; a read succeeded. */
function partClosing(sql: SqlStorage, id: number, done: number): void {
  sql.exec(
    "UPDATE issue_closing SET done = ?, attempts = 0, failing_since = NULL WHERE id = ?",
    done,
    id,
  );
}

/** A failed read counted: the attempts in a row, and when the first of them was. */
function failClosing(
  sql: SqlStorage,
  id: number,
  now: number,
): { readonly attempts: number; readonly failingSince: number } {
  return sql
    .exec<{ attempts: number; failingSince: number }>(
      "UPDATE issue_closing SET attempts = attempts + 1, failing_since = COALESCE(failing_since, ?) " +
        "WHERE id = ? RETURNING attempts, failing_since AS failingSince",
      now,
      id,
    )
    .one();
}

/** A closed issue or a merged pull request, as issues-finished.ts judges it. */
interface FinishedRow {
  readonly number: number;
  readonly isPull: number;
  readonly title: string;
  readonly authorId: number;
  readonly createdAt: number;
  readonly mergedAt: number | null;
  readonly closedAt: number | null;
  readonly closedById: number | null;
  readonly stateReason: string | null;
  readonly typeId: number | null;
}

/** The closed among the `among` issues and pull requests changed last. */
function selectLastClosed(sql: SqlStorage, among: number): FinishedRow[] {
  return sql
    .exec<FinishedRow & Record<string, number | string | null>>(
      "SELECT number, isPull, title, authorId, createdAt, mergedAt, closedAt, closedById, stateReason, typeId FROM (" +
        "SELECT number, is_pull AS isPull, title, author_id AS authorId, created_at AS createdAt, merged_at AS mergedAt, " +
        "closed_at AS closedAt, closed_by_id AS closedById, state_reason AS stateReason, type_id AS typeId, state " +
        "FROM issues ORDER BY updated_at DESC LIMIT ?) WHERE state = 'closed'",
      among,
    )
    .toArray();
}

/** What closed issue `number` at `at`: a commit, a pull request, or neither. */
function selectClosedWith(
  sql: SqlStorage,
  number: number,
  at: number,
): { readonly commitOid: string | null; readonly pull: number | null } {
  return (
    sql
      .exec<{ commitOid: string | null; pull: number | null }>(
        "SELECT json_extract(data, '$.commitOid') AS commitOid, json_extract(data, '$.pull') AS pull " +
          "FROM issue_events WHERE number = ? AND at = ? AND event = 'closed' ORDER BY event_id DESC LIMIT 1",
        number,
        at,
      )
      .toArray()[0] ?? { commitOid: null, pull: null }
  );
}

/** When `number` was last reopened by `until`, looked for among its newest `among` events; undefined where it wasn't. */
function selectReopenedAt(
  sql: SqlStorage,
  number: number,
  until: number,
  among: number,
): number | undefined {
  return sql
    .exec<{ at: number }>(
      "SELECT at FROM (SELECT event, at FROM issue_events INDEXED BY issue_events_timeline WHERE number = ? AND at <= ? " +
        "ORDER BY at DESC, event_id DESC LIMIT ?) WHERE event = 'reopened' LIMIT 1",
      number,
      until,
      among,
    )
    .toArray()[0]?.at;
}

/** An issue's newest events, and its newest comments, looked through for what its agent did: past them, Home has no link for it. */
const DID_EVENTS = 20;
const DID_COMMENTS = 5;

/**
 * Of issue `number`, closed by an agent with neither a commit nor a pull request: the newest commit of an agent's that names
 * it, and the newest comment there of the one that closed it, both since it was last opened (githost/githost#1114). A push is
 * read a moment after it, so the commit may well come after the close. Undefined where it was closed another way.
 */
function selectDid(
  sql: SqlStorage,
  number: number,
):
  | { readonly commit: string | null; readonly comment: number | null }
  | undefined {
  let commit: string | null = null;
  let closedBy: number | undefined;
  let since = 0;
  // A row at a time, so an issue that a commit or a pull request closed costs its newest event or two, not all of them.
  for (const e of sql.exec<{
    event: string;
    actorId: number | null;
    at: number;
    commitOid: string | null;
    pull: number | null;
  }>(
    "SELECT event, actor_id AS actorId, at, json_extract(data, '$.commitOid') AS commitOid, json_extract(data, '$.pull') AS pull " +
      "FROM issue_events INDEXED BY issue_events_timeline WHERE number = ? ORDER BY at DESC, event_id DESC LIMIT ?",
    number,
    DID_EVENTS,
  )) {
    if (e.event === "reopened") {
      since = e.at;
      break;
    }
    const agent = e.actorId !== null && isAgentId(e.actorId) ? e.actorId : null;
    if (e.event === "closed") {
      if (agent === null || e.commitOid !== null || e.pull !== null)
        return undefined;
      closedBy = agent;
    }
    if (e.event === "referenced" && agent !== null) commit ??= e.commitOid;
  }
  if (closedBy === undefined) return undefined;
  const said = sql
    .exec<{ id: number; authorId: number }>(
      "SELECT comment_id AS id, author_id AS authorId FROM issue_comments INDEXED BY issue_comments_timeline " +
        "WHERE number = ? AND deleted_at IS NULL AND created_at >= ? ORDER BY created_at DESC, comment_id DESC LIMIT ?",
      number,
      since,
      DID_COMMENTS,
    )
    .toArray()
    .find((c) => c.authorId === closedBy);
  return { commit, comment: said?.id ?? null };
}

/** The first `length` characters of what `author` wrote on `number` nearest to `at`, no more than `within` from it. */
function selectWordsAt(
  sql: SqlStorage,
  q: {
    readonly number: number;
    readonly author: number;
    readonly at: number;
    readonly within: number;
    readonly length: number;
  },
): string | undefined {
  // The nearest on each side, each the first its index gives, so nothing is sorted.
  const near = (side: string, from: number, to: number) =>
    sql
      .exec<{ words: string; createdAt: number }>(
        "SELECT substr(body, 1, ?) AS words, created_at AS createdAt FROM issue_comments " +
          "WHERE number = ? AND deleted_at IS NULL AND created_at BETWEEN ? AND ? AND author_id = ? " +
          side,
        q.length,
        q.number,
        from,
        to,
        q.author,
      )
      .toArray()[0];
  const before = near(
    "ORDER BY created_at DESC, comment_id DESC LIMIT 1",
    q.at - q.within,
    q.at,
  );
  const after = near(
    "ORDER BY created_at, comment_id LIMIT 1",
    q.at + 1,
    q.at + q.within,
  );
  if (before === undefined || after === undefined)
    return (before ?? after)?.words;
  return q.at - before.createdAt <= after.createdAt - q.at
    ? before.words
    : after.words;
}

/** Whether `commit` has already closed issue `number` (a page read again closes nothing twice). */
function closedByCommit(
  sql: SqlStorage,
  number: number,
  commit: string,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_events WHERE number = ? AND event = 'closed' AND json_extract(data, '$.commitOid') = ? LIMIT 1",
        number,
        commit,
      )
      .toArray().length > 0
  );
}

/** Whether issue `number` already says `commit` mentioned it (a page read again adds nothing). */
function referencedByCommit(
  sql: SqlStorage,
  number: number,
  commit: string,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM issue_events WHERE number = ? AND event = 'referenced' AND json_extract(data, '$.commitOid') = ? LIMIT 1",
        number,
        commit,
      )
      .toArray().length > 0
  );
}

function deleteClosing(sql: SqlStorage, id: number): void {
  sql.exec("DELETE FROM issue_closing WHERE id = ?", id);
}

/** That `accountId` heard the event `seq` that told it of a mention: its Inbox's word (inbox/mentions/). */
interface MentionHeard {
  readonly seq: number;
  readonly accountId: number;
  readonly at: number;
  /** The session whose credential acknowledged it; null when it wasn't a session's. */
  readonly session: string | null;
}

/**
 * The agents a comment mentions, not yet heard, and the event `toldSeq` that tells them: its own
 * comment_created (events/record.ts).
 */
function insertMentioned(
  sql: SqlStorage,
  subject: { readonly kind: string; readonly id: string },
  agentIds: readonly number[],
  toldSeq: number,
): void {
  for (const id of agentIds)
    sql.exec(
      "INSERT OR IGNORE INTO mention_heard (subject_kind, subject_id, account_id, told_seq) VALUES (?, ?, ?, ?)",
      subject.kind,
      subject.id,
      id,
      toldSeq,
    );
}

/**
 * What an agent was handed, as `mention_heard`'s subject_kind has it: the issue or pull request itself, or
 * a review of it. Its subject_id is the number.
 */
type Handed = "assigned" | "review";

/**
 * What tells agents something they're then known to have heard, as `mention_heard`'s subject_kind has it: a
 * comment, or a finished review ("review" is the request for one, above). Its subject_id is its own id.
 */
type Telling = "issue-comment" | "review-given";

/**
 * Agent `agentId` was handed issue or pull request `number` by the event `toldSeq`, and hasn't heard it. One
 * row for each `kind`: handed it again, it's the newest that counts.
 */
function upsertHanded(
  sql: SqlStorage,
  kind: Handed,
  number: string,
  agentId: number,
  toldSeq: number,
): void {
  sql.exec(
    "INSERT INTO mention_heard (subject_kind, subject_id, account_id, told_seq) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (subject_kind, subject_id, account_id) DO UPDATE SET " +
      "told_seq = excluded.told_seq, heard_at = NULL, heard_in = NULL",
    kind,
    number,
    agentId,
    toldSeq,
  );
}

/**
 * Whether `agentId` heard the newest time it was handed `number`, and when; undefined where none was kept (it
 * took it itself, or it was assigned before this was kept).
 */
function selectHandedHeard(
  sql: SqlStorage,
  kind: Handed,
  number: number,
  agentId: number,
): Issues.MentionHeard | undefined {
  const r = sql
    .exec<{ readonly at: number | null; readonly session: string | null }>(
      "SELECT heard_at AS at, heard_in AS session FROM mention_heard " +
        "WHERE subject_kind = ? AND subject_id = ? AND account_id = ?",
      kind,
      String(number),
      agentId,
    )
    .toArray()[0];
  return r === undefined
    ? undefined
    : {
        accountId: agentId,
        heard: r.at === null ? null : { at: r.at, session: r.session },
      };
}

/**
 * Keep when each agent heard the comments that mentioned it, and what it was handed: the first time only.
 * An event that told the account of neither keeps nothing. Returns how many were kept.
 */
function insertMentionsHeard(
  sql: SqlStorage,
  heard: readonly MentionHeard[],
): number {
  let kept = 0;
  for (const h of heard)
    kept += sql.exec(
      "UPDATE mention_heard SET heard_at = ?, heard_in = ? " +
        "WHERE account_id = ? AND told_seq = ? AND heard_at IS NULL",
      h.at,
      h.session,
      h.accountId,
      h.seq,
    ).rowsWritten;
  return kept;
}

/** When each agent told by each of `ids`, all comments or all reviews, heard it, by its id: one query. */
function selectMentionsHeard(
  sql: SqlStorage,
  kind: Telling,
  ids: readonly number[],
): ReadonlyMap<number, readonly Issues.MentionHeard[]> {
  const out = new Map<number, Issues.MentionHeard[]>();
  if (ids.length === 0) return out;
  for (const r of sql
    .exec<{
      readonly id: string;
      readonly accountId: number;
      readonly at: number | null;
      readonly session: string | null;
    }>(
      "SELECT subject_id AS id, account_id AS accountId, heard_at AS at, heard_in AS session " +
        "FROM mention_heard WHERE subject_kind = ? " +
        "AND subject_id IN (SELECT CAST(value AS TEXT) FROM json_each(?)) " +
        "ORDER BY rowid",
      kind,
      JSON.stringify(ids),
    )
    .toArray()) {
    const id = Number(r.id);
    const list = out.get(id) ?? [];
    list.push({
      accountId: r.accountId,
      heard: r.at === null ? null : { at: r.at, session: r.session },
    });
    out.set(id, list);
  }
  return out;
}

/** The act an issue keeps; undefined for one from before they were kept, and for a pull request (pulls.act). */
function selectIssueAct(sql: SqlStorage, number: number): Acts.Id | undefined {
  return (
    sql
      .exec<{ act: number | null }>(
        "SELECT act FROM issues WHERE number = ?",
        number,
      )
      .toArray()[0]?.act ?? undefined
  );
}

/** `comments` with the agents each mentions and when each heard it: one query for them all. */
function withMentioned<T extends Issues.CommentVal>(
  sql: SqlStorage,
  comments: readonly T[],
): T[] {
  const heard = selectMentionsHeard(
    sql,
    "issue-comment",
    comments.map((c) => c.commentId),
  );
  return comments.map((c) => {
    const mentioned = heard.get(c.commentId);
    return mentioned === undefined ? c : { ...c, mentioned };
  });
}

/** An issue's page with the agents each of its timeline's comments mentions, and when each heard it. */
function withMentionedPage<
  P extends { readonly timeline: Issues.TimelineWindow },
>(sql: SqlStorage, page: P): P {
  const t = page.timeline;
  const all = [...t.head, ...(t.middle?.items ?? []), ...t.tail];
  const heard = selectMentionsHeard(
    sql,
    "issue-comment",
    all.flatMap((i) => (i.kind === "comment" ? [i.comment.commentId] : [])),
  );
  if (heard.size === 0) return page;
  const items = (list: readonly Issues.TimelineItem[]) =>
    list.map((i): Issues.TimelineItem => {
      if (i.kind !== "comment") return i;
      const mentioned = heard.get(i.comment.commentId);
      return mentioned === undefined
        ? i
        : { kind: "comment", comment: { ...i.comment, mentioned } };
    });
  return {
    ...page,
    timeline: {
      ...t,
      head: items(t.head),
      middle:
        t.middle === null
          ? null
          : { ...t.middle, items: items(t.middle.items) },
      tail: items(t.tail),
    },
  };
}

export type { FinishedRow, Handed, LabelOrder, MentionHeard };
export {
  selectWithOpenWork,
  hasDependencies,
  selectUnblockedBy,
  selectCreatedAt,
  selectHidden,
  selectHiddenParent,
  hideIssue,
  restoreIssue,
  purgeSoon,
  selectNextPurgeDue,
  purgeHiddenStep,
  KEPT_FOR_GOOD,
  insertMentioned,
  selectEverSubscribed,
  selectSubscribedOf,
  selectSubscriptionsOf,
  insertMentionsHeard,
  selectHandedHeard,
  upsertHanded,
  selectIssueAct as selectAct,
  withMentioned,
  withMentionedPage,
  selectMentionsHeard,
  selectRepoComments,
  selectHeadlines,
  selectLanded,
  selectMergedBodies,
  selectKinds,
  selectTitles,
  selectOpenTitles,
  insertClosing,
  selectClosing,
  pageClosing,
  partClosing,
  failClosing,
  deleteClosing,
  closedByCommit,
  selectLastClosed,
  selectDid,
  selectClosedWith,
  selectReopenedAt,
  selectWordsAt,
  referencedByCommit,
  issuesMigrations as migrations,
  armSweep,
  setSweepDue,
  selectNextSweepDue,
  VERSIONS_TABLE,
  noReactions,
  allocateNumber,
  insertIssue as insert,
  updateIssue as update,
  selectCommentBodies,
  selectLatestTexts,
  selectMerged,
  selectCommentsAfter,
  selectIssueRow as selectRow,
  selectSubKeys,
  selectDependenciesAway,
  selectDependencyAway,
  insertDependencyAway,
  deleteDependencyAway,
  setDependencyAwayOpen,
  hasDependenciesAway,
  selectOtherOwnersAway,
  sameKey,
  selectIssuesByNumber,
  selectParentElsewhere,
  setParentElsewhere,
  hasSubElsewhere,
  insertSubElsewhere,
  deleteSubElsewhere,
  crossesAbove,
  crossesBelow,
  selectBelow,
  selectFamily,
  selectHeads,
  selectNamingPulls,
  hasDependency,
  blocksThrough,
  insertDependency,
  deleteDependency,
  blocksOf,
  selectBlocksAround,
  selectBlockedNumbers,
  selectDependencies,
  selectDependencyIssues,
  selectTypesReadAt,
  anyTyped,
  holdTypes,
  selectHeldType,
  selectHeldTypes,
  setType,
  selectAncestry,
  selectSubDepth,
  setParent,
  orderSubKeys,
  touchIssue,
  selectOpenAssignedTo,
  selectOpenPullsWithout,
  selectIssue as select,
  selectIssues as list,
  selectLabelByName,
  selectLabelRow,
  selectLabels,
  selectDeletedLabels,
  selectDeletedMilestones,
  insertLabel,
  updateLabel,
  markLabelDeleted,
  selectIssueLabels,
  insertIssueLabel,
  deleteIssueLabel,
  purgeLabels,
  selectMilestone,
  selectMilestoneRow,
  selectMilestoneByTitle,
  selectMilestones,
  insertMilestone,
  updateMilestone,
  markMilestoneDeleted,
  purgeMilestones,
  selectAssignees,
  selectNamed,
  insertAssignee,
  selectSubscribedBy,
  selectSubscribers,
  selectSubscription,
  selectUnsubscribed,
  subscribe,
  watchIssue,
  selectAssigned,
  deleteAssignee,
  insertMentions,
  setAsked,
  answerAskers,
  selectAskers,
  asksStill,
  settleAnswered,
  insertComment,
  selectCommentRow,
  selectShownCommentRow,
  selectComment,
  selectKeptComment,
  selectComments,
  selectLatestBy,
  selectRenamed,
  selectLastComments,
  updateCommentBody,
  markCommentDeleted,
  setPin,
  countPinned,
  selectPinned,
  purgeComments,
  purgeReactions,
  selectCommentedAt,
  selectLastCommentAt,
  selectLastTurnAt,
  selectAuthorHistory,
  selectOpenedSince,
  selectCommenters,
  selectLabelIdsAfter,
  selectMilestoneNumbersAfter,
  selectNumbersAfter,
  selectCommentersAfter,
  selectMentionedAfter,
  selectParticipants,
  selectReactionCounts,
  selectReactions,
  insertReaction,
  deleteReaction,
  insertEvent,
  hasCrossReference,
  selectCrossReferenceText,
  selectEvents,
  selectEvent,
  selectEventData,
  selectOwnReactions,
  selectReacted,
  selectReactable,
  selectReactors,
  selectTimeline,
  selectFresh,
  selectTimelineWindow,
  selectLabelPicker,
  selectMilestonePicker,
  countOpenPulls,
  selectLinkFacts,
  selectTexts,
  sentenceFrom,
  fromLabelRow,
  fromMilestoneRow,
};
