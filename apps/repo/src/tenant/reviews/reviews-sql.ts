// The reviews aspect's table: the Tenant's repositories' issues and pull requests.
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0011 from "../../../migrations/reviews/0011-tables.sql";
import migration0012 from "../../../migrations/reviews/0012-people-waiting.sql";
import migration0013 from "../../../migrations/reviews/0013-repo-updated.sql";
import migration0014 from "../../../migrations/reviews/0014-milestones.sql";
import migration0015 from "../../../migrations/reviews/0015-author.sql";
import migration0016 from "../../../migrations/reviews/0016-author-relation.sql";
import migration0017 from "../../../migrations/reviews/0017-blocked.sql";
import migration0018 from "../../../migrations/reviews/0018-words.sql";
import migration0019 from "../../../migrations/reviews/0019-author-head.sql";
import { AGENT_IDS } from "@githost/directory/read";
import type { Migration } from "@githost/lib/migrate";
import type * as ReachSql from "../reach/reach-sql.ts";
import * as Reviews from "./reviews.ts";

const reviewsMigrations: readonly Migration[] = [
  { aspect: "reviews", version: 11, name: "tables", sql: migration0011 },
  {
    aspect: "reviews",
    version: 12,
    name: "people-waiting",
    sql: migration0012,
  },
  { aspect: "reviews", version: 13, name: "repo-updated", sql: migration0013 },
  { aspect: "reviews", version: 14, name: "milestones", sql: migration0014 },
  { aspect: "reviews", version: 15, name: "author", sql: migration0015 },
  {
    aspect: "reviews",
    version: 16,
    name: "author-relation",
    sql: migration0016,
  },
  { aspect: "reviews", version: 17, name: "blocked", sql: migration0017 },
  { aspect: "reviews", version: 18, name: "words", sql: migration0018 },
  { aspect: "reviews", version: 19, name: "author-head", sql: migration0019 },
];

/** An entry's waiting key as its people's rows hold it: its own while an open pull, else null. */
const PEOPLE_WAITING =
  "(SELECT CASE WHEN kind = 'pull' AND state = 'open' THEN waiting_since END FROM reviews " +
  "WHERE repo_id = ? AND number = ?)";

/** review_people's roles: the bits of `roles`. */
const ASSIGNED = 1;
const REQUESTED = 2;
const MENTIONED = 4;
const COMMENTED = 8;

/** Add `role` to each of `ids` on the entry, while it's held (each once, by the key). */
function addPeople(
  sql: SqlStorage,
  repoId: number,
  number: number,
  ids: readonly number[],
  role: number,
): void {
  if (ids.length === 0) return;
  sql.exec(
    "INSERT INTO review_people (repo_id, number, account_id, roles, waiting_since) " +
      "SELECT ?, ?, value, ?, " +
      PEOPLE_WAITING +
      " FROM json_each(?) " +
      "WHERE EXISTS (SELECT 1 FROM reviews WHERE repo_id = ? AND number = ?) " +
      "ON CONFLICT (repo_id, number, account_id) DO UPDATE SET roles = roles | excluded.roles " +
      "WHERE roles <> roles | excluded.roles",
    repoId,
    number,
    role,
    repoId,
    number,
    JSON.stringify([...new Set(ids)]),
    repoId,
    number,
  );
}

/**
 * Who an event adds to an entry: its mentions and a comment's author. These only grow, so they're
 * added whatever the delivery's order (a late one adds what it adds, and a repeat nothing).
 */
function addedPeople(
  sql: SqlStorage,
  repoId: number,
  number: number,
  added: Reviews.PeopleAdded,
): void {
  addPeople(sql, repoId, number, added.mentioned, MENTIONED);
  if (added.commenter !== null)
    addPeople(sql, repoId, number, [added.commenter], COMMENTED);
}

/** People an entry has had all along: added as addedPeople's are. None to one not held here. */
function keptPeople(
  sql: SqlStorage,
  repoId: number,
  number: number,
  mentioned: readonly number[],
  commenters: readonly number[],
): void {
  addPeople(sql, repoId, number, mentioned, MENTIONED);
  addPeople(sql, repoId, number, commenters, COMMENTED);
}

/** How issues stand among their dependencies now, each written only where it differs. */
function putBlocks(
  sql: SqlStorage,
  repoId: number,
  issues: readonly Reviews.Blocks[],
): void {
  for (const i of issues)
    sql.exec(
      "UPDATE reviews SET blocked = ?1, blocking = ?2 WHERE repo_id = ?3 AND number = ?4 " +
        "AND (blocked IS NOT ?1 OR blocking IS NOT ?2)",
      Number(i.blocked),
      Number(i.blocking),
      repoId,
      i.number,
    );
}

/** A label's name as label: matches it (GitHub's are case-insensitive). */
const labelKey = (name: string): string => name.toLowerCase();

/** A repository's label as it stands now: one row, however many entries carry it. */
function putLabel(sql: SqlStorage, repoId: number, l: Reviews.Label): void {
  sql.exec(
    "INSERT INTO repo_labels (repo_id, label_id, name, name_lc, color, deleted) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (repo_id, label_id) DO UPDATE SET name = excluded.name, name_lc = excluded.name_lc, " +
      "color = excluded.color, deleted = excluded.deleted",
    repoId,
    l.labelId,
    l.name,
    labelKey(l.name),
    l.color,
    l.deleted ? 1 : 0,
  );
}

function putMilestone(
  sql: SqlStorage,
  repoId: number,
  m: Reviews.Milestone,
): void {
  sql.exec(
    "INSERT INTO repo_milestones (repo_id, number, title, title_lc, deleted) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (repo_id, number) DO UPDATE SET title = excluded.title, title_lc = excluded.title_lc, " +
      "deleted = excluded.deleted",
    repoId,
    m.number,
    m.title,
    m.title.toLowerCase(),
    m.deleted ? 1 : 0,
  );
}

/** Whether a live milestone has this title, in one repository, in those of `within`, or in any. */
function hasMilestone(
  sql: SqlStorage,
  repoId: number | null,
  title: string,
  within: readonly number[] | null,
): boolean {
  const titled =
    "SELECT 1 FROM repo_milestones WHERE title_lc = ? AND deleted = 0";
  if (within !== null)
    return (
      sql
        .exec(
          titled + " AND repo_id IN (SELECT value FROM json_each(?)) LIMIT 1",
          title.toLowerCase(),
          JSON.stringify(within),
        )
        .toArray().length > 0
    );
  const rows =
    repoId === null
      ? sql.exec(titled + " LIMIT 1", title.toLowerCase())
      : sql.exec(
          titled + " AND repo_id = ? LIMIT 1",
          title.toLowerCase(),
          repoId,
        );
  return rows.toArray().length > 0;
}

/** An entry's columns in `reviews` beside its key, as they're stored. */
type EntryColumns = Readonly<Record<string, string | number | null>>;

/**
 * The entry's row, written only where it differs: its rowid, or undefined when the one held is newer.
 * A pull's wait keeps its start while whom it waits on (`waiting`) stays the same.
 */
function putEntry(
  sql: SqlStorage,
  e: Reviews.Entry,
  waiting: string | null,
  at: number,
): number | undefined {
  const next: EntryColumns = {
    kind: e.kind,
    state: e.state,
    title: e.title,
    author_id: e.authorId,
    involved: JSON.stringify(e.involved),
    updated_at: e.updatedAt,
    comments: e.comments,
    pull: e.pull === null ? null : JSON.stringify({ ...e.pull, verdicts: [] }),
    waiting_key: waiting,
    waiting_since: at,
    created_at: e.createdAt,
    closed_at: e.closedAt,
    merged_at: e.mergedAt,
    parent: e.parent,
    type_id: e.typeId,
    milestone: e.milestone,
    author_relation: e.authorRelation,
    blocked: e.blocked === null ? null : Number(e.blocked),
    blocking: e.blocking === null ? null : Number(e.blocking),
  };
  const names = Object.keys(next);
  const held = sql
    .exec<Record<string, string | number | null>>(
      "SELECT rowid AS id, " +
        names.join(", ") +
        " FROM reviews WHERE repo_id = ? AND number = ?",
      e.repoId,
      e.number,
    )
    .toArray()[0];
  if (held === undefined)
    return sql
      .exec<{ readonly id: number }>(
        "INSERT INTO reviews (repo_id, number, " +
          names.join(", ") +
          ") VALUES (?, ?, " +
          names.map(() => "?").join(", ") +
          ") RETURNING rowid AS id",
        e.repoId,
        e.number,
        ...Object.values(next),
      )
      .one().id;
  const id = Number(held["id"]);
  if (e.updatedAt < Number(held["updated_at"])) return undefined;
  const changed = names.filter(
    (name) =>
      held[name] !== next[name] &&
      (name !== "waiting_since" || held["waiting_key"] !== waiting),
  );
  if (changed.length > 0)
    sql.exec(
      "UPDATE reviews SET " +
        changed.map((name) => name + " = ?").join(", ") +
        " WHERE rowid = ?",
      ...changed.map((name) => next[name] ?? null),
      id,
    );
  // Its people's rows hold its waiting key while it's an open pull: one write each, only when
  // that key moves, it opens or closes, or it becomes a pull, never on a plain update.
  if (
    changed.some(
      (name) => name === "waiting_since" || name === "state" || name === "kind",
    )
  ) {
    const since = changed.includes("waiting_since")
      ? next.waiting_since
      : held["waiting_since"];
    sql.exec(
      "UPDATE review_people SET waiting_since = ?1 WHERE repo_id = ?2 AND number = ?3 " +
        "AND waiting_since IS NOT ?1",
      next.kind === "pull" && next.state === "open" ? since : null,
      e.repoId,
      e.number,
    );
  }
  return id;
}

/** Its assignees and requested reviewers are its whole lists: what this entry says, where it differs. */
function putAsked(sql: SqlStorage, e: Reviews.Entry): void {
  const asked = ASSIGNED | REQUESTED;
  const next = new Map<number, number>();
  for (const id of e.assignees) next.set(id, ASSIGNED);
  for (const id of e.requested) next.set(id, (next.get(id) ?? 0) | REQUESTED);
  const held = sql
    .exec<{ readonly id: number; readonly roles: number }>(
      "SELECT account_id AS id, roles FROM review_people WHERE repo_id = ? AND number = ? AND roles & ? <> 0",
      e.repoId,
      e.number,
      asked,
    )
    .toArray();
  if (
    held.length === next.size &&
    held.every((p) => (p.roles & asked) === next.get(p.id))
  )
    return;
  sql.exec(
    "UPDATE review_people SET roles = roles & ? WHERE repo_id = ? AND number = ?",
    ~asked,
    e.repoId,
    e.number,
  );
  addPeople(sql, e.repoId, e.number, e.assignees, ASSIGNED);
  addPeople(sql, e.repoId, e.number, e.requested, REQUESTED);
  sql.exec(
    "DELETE FROM review_people WHERE repo_id = ? AND number = ? AND roles = 0",
    e.repoId,
    e.number,
  );
}

/**
 * Write an entry unless a newer one is already here (deliveries may arrive late), and index its
 * title, body and comments for search (reviews_words). Only what differs is written: SQLite writes an
 * index again for every column an UPDATE names, changed or not, and a push to a pull request sends its
 * entry twice with the same title, text and people.
 */
function upsertReview(
  sql: SqlStorage,
  e: Reviews.Entry,
  text: Reviews.Text,
  at: number,
): void {
  // A pull's wait restarts at `at` (the event's time) when whom it waits on changes.
  const waiting = e.pull === null ? null : JSON.stringify(e.pull.waitingOn);
  const row = putEntry(sql, e, waiting, at);
  // The index entry follows the row it indexes (an older delivery wrote nothing).
  if (row === undefined) return;
  putAsked(sql, e);
  // Its labels are its live ones, replaced; a deleted label's row stays, as the Repo keeps it, for
  // a restore to show again.
  const labelIds = JSON.stringify(e.labelIds);
  sql.exec(
    "DELETE FROM review_labels WHERE repo_id = ? AND number = ? " +
      "AND label_id NOT IN (SELECT value FROM json_each(?)) AND NOT EXISTS (SELECT 1 FROM repo_labels l " +
      "WHERE l.repo_id = review_labels.repo_id AND l.label_id = review_labels.label_id AND l.deleted = 1)",
    e.repoId,
    e.number,
    labelIds,
  );
  sql.exec(
    "INSERT INTO review_labels (repo_id, number, label_id) SELECT ?, ?, value FROM json_each(?) " +
      "WHERE true ON CONFLICT DO NOTHING",
    e.repoId,
    e.number,
    labelIds,
  );
  // Its queue entry, as it stands: replaced, or gone.
  if (e.queue === null)
    sql.exec(
      "DELETE FROM review_queue WHERE repo_id = ? AND number = ?",
      e.repoId,
      e.number,
    );
  else
    sql.exec(
      "INSERT INTO review_queue (repo_id, number, base, seq, state, enqueued_at) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, number) DO UPDATE SET base = excluded.base, seq = excluded.seq, " +
        "state = excluded.state, enqueued_at = excluded.enqueued_at",
      e.repoId,
      e.number,
      e.queue.base,
      e.queue.seq,
      e.queue.state,
      e.queue.enqueuedAt,
    );
  const indexed = sql
    .exec<{
      readonly title: string;
      readonly body: string;
      readonly comments: string;
    }>("SELECT title, body, comments FROM reviews_words WHERE rowid = ?", row)
    .toArray()[0];
  if (
    indexed?.title !== e.title ||
    indexed.body !== text.body ||
    indexed.comments !== text.comments
  ) {
    sql.exec("DELETE FROM reviews_words WHERE rowid = ?", row);
    sql.exec(
      "INSERT INTO reviews_words (rowid, title, body, comments) VALUES (?, ?, ?, ?)",
      row,
      e.title,
      text.body,
      text.comments,
    );
  }
  // The verdicts that changed most recently; the rest are held from earlier entries.
  for (const v of e.pull?.verdicts ?? [])
    sql.exec(
      "INSERT INTO review_verdicts (repo_id, number, account_id, state, revision) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, number, account_id) DO UPDATE SET state = excluded.state, revision = excluded.revision " +
        "WHERE state <> excluded.state OR revision <> excluded.revision",
      e.repoId,
      e.number,
      v.accountId,
      v.state,
      v.revision,
    );
}

function removeReview(sql: SqlStorage, repoId: number, number: number): void {
  for (const table of ["review_people", "review_labels", "review_queue"])
    sql.exec(
      "DELETE FROM " + table + " WHERE repo_id = ? AND number = ?",
      repoId,
      number,
    );
  sql.exec(
    "DELETE FROM review_verdicts WHERE repo_id = ? AND number = ?",
    repoId,
    number,
  );
  // The index entry first: its subquery reads the row about to go.
  sql.exec(
    "DELETE FROM reviews_words WHERE rowid IN (SELECT rowid FROM reviews WHERE repo_id = ? AND number = ?)",
    repoId,
    number,
  );
  sql
    .exec(
      "DELETE FROM reviews WHERE repo_id = ? AND number = ? RETURNING number",
      repoId,
      number,
    )
    .toArray();
}

function removeRepoReviews(sql: SqlStorage, repoId: number): void {
  for (const table of [
    "review_people",
    "review_labels",
    "review_queue",
    "repo_labels",
    "repo_milestones",
  ])
    sql.exec("DELETE FROM " + table + " WHERE repo_id = ?", repoId);
  sql.exec("DELETE FROM review_verdicts WHERE repo_id = ?", repoId);
  sql.exec(
    "DELETE FROM reviews_words WHERE rowid IN (SELECT rowid FROM reviews WHERE repo_id = ?)",
    repoId,
  );
  sql
    .exec("DELETE FROM reviews WHERE repo_id = ? RETURNING number", repoId)
    .toArray();
}

/**
 * Pages of the search index one merge step writes, about: at 64,000 bytes each, some 1 MB. What a
 * step deletes besides is the pages it has merged away.
 */
const MERGE_PAGES = 16;

/**
 * One step of merging reviews_words into one segment, which drops the words of entries no longer
 * there: `start` takes in every segment as it stands (FTS5's negative merge). Whether there's more
 * to do: FTS5 has nothing left when a merge changes fewer than two rows.
 */
function mergeWords(sql: SqlStorage, start: boolean): boolean {
  const changes = () =>
    sql.exec<{ n: number }>("SELECT total_changes() AS n").one().n;
  const before = changes();
  sql.exec(
    "INSERT INTO reviews_words (reviews_words, rank) VALUES ('merge', ?)",
    start ? -MERGE_PAGES : MERGE_PAGES,
  );
  return changes() - before >= 2;
}

/** A review row with the reader's rank on its repository. */
type ReviewRow = {
  readonly repoId: number;
  readonly number: number;
  readonly kind: Reviews.Entry["kind"];
  readonly state: Reviews.Entry["state"];
  readonly title: string;
  readonly authorId: number;
  readonly authorRelation: string | null;
  readonly involved: string;
  readonly updatedAt: number;
  readonly comments: number;
  readonly pull: string | null;
  /**
   * Its live labels, as a JSON array of {name, color} in no order: ordered by name in memory
   * (reviews-ops labelsOf), since SQL would sort them in a temporary b-tree (the wiki's What-githost-may-cost, rule 4).
   */
  readonly labels: string;
  readonly createdAt: number;
  readonly closedAt: number | null;
  readonly mergedAt: number | null;
  /** Its queue entry's place (1 at the head), state and time; null when it isn't queued. */
  readonly queuePosition: number | null;
  readonly queueState: Reviews.Queue["state"] | null;
  readonly queuedAt: number | null;
  readonly rank: number;
  /** Since when a pull has waited on whom it waits on (0 for an issue). */
  readonly waitingSince: number;
  /** The reader's own verdict on it (review_verdicts), null for none. */
  readonly myState: Reviews.Verdict["state"] | null;
  readonly myRevision: number | null;
};

/**
 * Where a page resumes: past the last row's (key, repoId, number), its key the order's
 * (updatedAt, waitingSince, or in the created orders the number).
 */
interface ReviewKeyset {
  readonly key: number;
  readonly repoId: number;
  readonly number: number;
}

/** A review list's order: newest update first, the longest waiting first, or a search's own. */
type ReviewOrder = "updated" | "waiting" | Reviews.SearchOrder;

/** What an order's keyset starts with, and whether it goes down. */
const ORDERS: Readonly<
  Record<ReviewOrder, { readonly column: string; readonly desc: boolean }>
> = {
  updated: { column: "updated_at", desc: true },
  "updated-asc": { column: "updated_at", desc: false },
  waiting: { column: "waiting_since", desc: false },
  // One repository's, so the table's own key walks it.
  "created-desc": { column: "number", desc: true },
  "created-asc": { column: "number", desc: false },
};

/** What a review list keeps: its filters, as reviewsWhere writes them. */
interface ReviewFilters {
  readonly state: Reviews.Query["state"];
  readonly repoId: number | null;
  readonly kind: Reviews.Entry["kind"] | null;
  readonly authorId: number | null;
  readonly involvedId: number | null;
  /** Words every title must hold (matchOf's), or null: no search. */
  readonly match: string | null;
  /** A search's qualifiers. */
  readonly narrow: Reviews.Narrow;
  /**
   * The kinds the reader's token or grant doesn't open: left out but on a public repository. A
   * condition like the others, so the count and a search's words tell no more than the page.
   */
  readonly closed: readonly Reviews.Entry["kind"][];
  /**
   * The repositories a reader who doesn't read them all here may (`repoId`'s alone, when it's named):
   * everything the list reads, counts or stops at is theirs. Null: a reader who reads them all.
   */
  readonly within: readonly number[] | null;
}

/** A list's filters as SQL conditions on `reviews AS v`, and their arguments in order. */
/** An account in an entry's people with any of a mask's roles: binds the account, then the mask. */
const PERSON =
  "EXISTS (SELECT 1 FROM review_people p WHERE p.repo_id = v.repo_id AND p.number = v.number " +
  "AND p.account_id = ? AND p.roles & ? != 0)";

/** An entry's labels that aren't deleted, as `l`: the FROM and WHERE of a subquery on `v`. */
const LIVE_LABELS =
  "review_labels rl JOIN repo_labels l ON l.repo_id = rl.repo_id AND l.label_id = rl.label_id " +
  "WHERE rl.repo_id = v.repo_id AND rl.number = v.number AND l.deleted = 0";

/** An entry's milestone that isn't deleted, found by its number. */
const LIVE_MILESTONE =
  "repo_milestones m WHERE m.repo_id = v.repo_id AND m.number = v.milestone AND m.deleted = 0";

/** An entry's rolled-up checks, by status:'s words for them. */
const CHECKS = {
  pending: "pending",
  success: "passing",
  failure: "failing",
} as const;

function reviewsWhere(
  q: ReviewFilters,
  /** The entries are read from `within`'s repositories alone, which were chosen by what's asked of a repository. */
  held = false,
): {
  readonly where: string[];
  readonly args: (number | string)[];
} {
  const where: string[] = [];
  const args: (number | string)[] = [];
  if (q.match !== null) {
    // Asked of each entry the page reads: a search with more words found than namedKeys reads walks
    // its order (#489), so the index is looked into a row at a time, never read whole.
    where.push(
      "EXISTS (SELECT 1 FROM reviews_words WHERE reviews_words MATCH ? AND rowid = v.rowid)",
    );
    args.push(q.match);
  }
  if (q.state === "open") where.push("v.state = 'open'");
  if (q.state === "closed") where.push("v.state IN ('closed', 'merged')");
  if (q.repoId !== null) {
    where.push("v.repo_id = ?");
    args.push(q.repoId);
  }
  if (q.within !== null && !held) {
    where.push("v.repo_id IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(q.within));
  }
  if (q.kind === "issue") where.push("v.kind = 'issue'");
  if (q.kind === "pull") where.push("v.kind = 'pull'");
  if (q.authorId !== null) {
    where.push("v.author_id = ?");
    args.push(q.authorId);
  }
  if (q.involvedId !== null) {
    where.push(PERSON);
    args.push(q.involvedId, ASSIGNED | REQUESTED);
  }
  if (q.closed.length > 0) {
    where.push(
      "(v.kind NOT IN (SELECT value FROM json_each(?)) OR EXISTS (SELECT 1 FROM repos o " +
        "WHERE o.repo_id = v.repo_id AND o.visibility = 'public'))",
    );
    args.push(JSON.stringify(q.closed));
  }
  const n = q.narrow;
  if (n.authorId !== undefined) {
    where.push("v.author_id = ?");
    args.push(n.authorId);
  }
  if (n.involvedId !== undefined) {
    where.push(PERSON);
    args.push(n.involvedId, ASSIGNED);
  }
  if (n.noAssignee === true)
    where.push(
      "NOT EXISTS (SELECT 1 FROM review_people p WHERE p.repo_id = v.repo_id AND p.number = v.number AND p.roles & " +
        String(ASSIGNED) +
        " != 0)",
    );
  if (n.requestedId !== undefined) {
    where.push(PERSON);
    args.push(n.requestedId, REQUESTED);
  }
  if (n.mentionedId !== undefined) {
    where.push(PERSON);
    args.push(n.mentionedId, MENTIONED);
  }
  if (n.commenterId !== undefined) {
    where.push(PERSON);
    args.push(n.commenterId, COMMENTED);
  }
  if (n.involvesId !== undefined) {
    where.push("(v.author_id = ? OR " + PERSON + ")");
    args.push(
      n.involvesId,
      n.involvesId,
      ASSIGNED | REQUESTED | MENTIONED | COMMENTED,
    );
  }
  if (n.ownerId !== undefined) {
    where.push(
      "EXISTS (SELECT 1 FROM repos o WHERE o.repo_id = v.repo_id AND o.owner_id = ?)",
    );
    args.push(n.ownerId);
  }
  // One group's names in one bound argument: DO SQL takes at most 100 a statement.
  for (const group of n.labels ?? []) {
    where.push(
      "EXISTS (SELECT 1 FROM " +
        LIVE_LABELS +
        " AND l.name_lc IN (SELECT value FROM json_each(?)))",
    );
    args.push(JSON.stringify(group.map(labelKey)));
  }
  for (const group of n.notLabels ?? []) {
    where.push(
      "NOT EXISTS (SELECT 1 FROM " +
        LIVE_LABELS +
        " AND l.name_lc IN (SELECT value FROM json_each(?)))",
    );
    args.push(JSON.stringify(group.map(labelKey)));
  }
  if (n.noLabel === true)
    where.push("NOT EXISTS (SELECT 1 FROM " + LIVE_LABELS + ")");
  if (n.milestone !== undefined) {
    where.push(
      "EXISTS (SELECT 1 FROM " + LIVE_MILESTONE + " AND m.title_lc = ?)",
    );
    args.push(n.milestone.toLowerCase());
  }
  if (n.noMilestone === true)
    where.push("NOT EXISTS (SELECT 1 FROM " + LIVE_MILESTONE + ")");
  if (n.parent !== undefined) {
    where.push("v.parent = ?");
    args.push(n.parent);
  }
  // The Tenant's own issue types name it: an organization's, as it names them now.
  if (n.type !== undefined) {
    where.push(
      "v.type_id IN (SELECT type_id FROM issue_types WHERE name = ? COLLATE NOCASE)",
    );
    args.push(n.type);
  }
  if (n.hasParent !== undefined)
    where.push(n.hasParent ? "v.parent IS NOT NULL" : "v.parent IS NULL");
  // A type its organization deleted is none, as the issue's own read has it.
  if (n.typed !== undefined)
    where.push(
      (n.typed ? "" : "NOT ") +
        "COALESCE(v.type_id IN (SELECT type_id FROM issue_types), 0)",
    );
  // A sub-issue is in its parent's repository (reviews_parent answers it).
  if (n.subIssues !== undefined)
    where.push(
      (n.subIssues ? "" : "NOT ") +
        "EXISTS (SELECT 1 FROM reviews c WHERE c.repo_id = v.repo_id AND c.parent = v.number)",
    );
  if (n.blocked === true) where.push("v.blocked = 1");
  if (n.blocking === true) where.push("v.blocking = 1");
  if (n.among !== undefined) {
    where.push(AMONG);
    args.push(JSON.stringify(n.among));
  }
  if (n.merged === true) where.push("v.state = 'merged'");
  if (n.merged === false) where.push("v.state = 'closed'");
  if (n.draft !== undefined)
    where.push("json_extract(v.pull, '$.draft') = " + (n.draft ? "1" : "0"));
  for (const [path, value] of [
    ["$.baseRef", n.base],
    ["$.reviewState", n.review],
    ["$.checks", n.status === undefined ? undefined : CHECKS[n.status]],
  ] as const) {
    if (value === undefined) continue;
    where.push("json_extract(v.pull, '" + path + "') = ?");
    args.push(value);
  }
  // Once only: said twice, SQLite passes over an author's own index (reviews_author_open).
  if (pullsOnly(n) && q.kind !== "pull") where.push("v.kind = 'pull'");
  rangeWhere(where, args, "v.comments", n.comments);
  rangeWhere(where, args, "v.updated_at", n.updated);
  rangeWhere(where, args, "v.created_at", n.created);
  rangeWhere(where, args, "v.closed_at", n.closed);
  rangeWhere(where, args, "v.merged_at", n.mergedAt);
  // Archived repositories: out of a list spanning repositories unless asked for; one repository's
  // list keeps its own. One probe of the directory's row a candidate entry; those of `within`
  // were chosen by it (reviews-ops.ts readableFor).
  const archived = n.archived ?? (q.repoId === null ? false : "any");
  if (archived !== "any" && q.within === null)
    where.push(
      (archived ? "" : "NOT ") +
        "EXISTS (SELECT 1 FROM repos AS ar WHERE ar.repo_id = v.repo_id AND ar.archived = 1)",
    );
  return { where, args };
}

/** The entry is one of those named (Narrow's `among`): binds them as JSON. */
const AMONG =
  "EXISTS (SELECT 1 FROM json_each(?) AS a WHERE a.value ->> 0 = v.repo_id AND a.value ->> 1 = v.number)";

/** Whether a filter can match pull requests alone, so a list of both kinds is a list of those. */
const pullsOnly = (n: Reviews.Narrow): boolean =>
  n.merged !== undefined ||
  n.draft !== undefined ||
  n.base !== undefined ||
  n.review !== undefined ||
  n.status !== undefined ||
  n.requestedId !== undefined;

function rangeWhere(
  where: string[],
  args: (number | string)[],
  column: string,
  r: Reviews.Range | undefined,
): void {
  if (r === undefined) return;
  if (r.min !== null) {
    where.push(column + " >= ?");
    args.push(r.min);
  }
  if (r.max !== null) {
    where.push(column + " <= ?");
    args.push(r.max);
  }
}

/**
 * The one person a list is narrowed to, whose own rows can drive it: their review requests, their
 * mentions, what they commented on, what they're assigned, or (`involved`) assigned or asked. The
 * rest of the filters still apply to each row. Null where none is, or where `involves:` is (it
 * counts an author, whom review_people doesn't hold).
 */
function personOf<Q extends Pick<ReviewFilters, "narrow" | "involvedId">>(
  q: Q,
): {
  readonly accountId: number;
  readonly roles: number;
  readonly rest: Q;
} | null {
  const n = q.narrow;
  if (n.involvesId !== undefined) return null;
  const one = (
    accountId: number,
    roles: number,
    narrow: Reviews.Narrow,
  ): {
    readonly accountId: number;
    readonly roles: number;
    readonly rest: Q;
  } => ({
    accountId,
    roles,
    rest: { ...q, narrow },
  });
  if (n.requestedId !== undefined)
    return one(n.requestedId, REQUESTED, { ...n, requestedId: undefined });
  if (n.mentionedId !== undefined)
    return one(n.mentionedId, MENTIONED, { ...n, mentionedId: undefined });
  if (n.commenterId !== undefined)
    return one(n.commenterId, COMMENTED, { ...n, commenterId: undefined });
  if (n.involvedId !== undefined)
    return one(n.involvedId, ASSIGNED, { ...n, involvedId: undefined });
  return q.involvedId === null
    ? null
    : {
        accountId: q.involvedId,
        roles: ASSIGNED | REQUESTED,
        rest: { ...q, involvedId: null },
      };
}

/**
 * Every repository here that the one person a list is about is in, whatever their part: found from their own
 * rows, a seek a repository however many entries they have in it. Null where the list isn't about one person.
 */
function reposOf(
  sql: SqlStorage,
  q: Pick<ReviewFilters, "narrow" | "authorId" | "involvedId">,
): number[] | null {
  const n = q.narrow;
  const on = n.involvesId ?? personOf(q)?.accountId;
  const by =
    n.involvesId ?? (on === undefined ? (q.authorId ?? n.authorId) : undefined);
  if (on === undefined && by === undefined) return null;
  const seek = (table: string, column: string, id: number): number[] => {
    const next = `SELECT repo_id FROM ${table} WHERE ${column} = ? AND repo_id > `;
    return sql
      .exec<{ readonly id: number }>(
        `WITH RECURSIVE f(id) AS (SELECT (${next} 0 ORDER BY repo_id LIMIT 1) UNION ALL ` +
          `SELECT (${next} f.id ORDER BY repo_id LIMIT 1) FROM f WHERE f.id IS NOT NULL) ` +
          "SELECT id FROM f WHERE id IS NOT NULL",
        id,
        id,
      )
      .toArray()
      .map((r) => r.id);
  };
  return [
    ...new Set([
      ...(on === undefined ? [] : seek("review_people", "account_id", on)),
      ...(by === undefined
        ? []
        : seek("reviews INDEXED BY reviews_author", "author_id", by)),
    ]),
  ];
}

/**
 * What a listed row reads, each with the reader's rank on its repository: the SELECT, then the FROM
 * (`v` for reviews), then LISTED_JOINS. Binds the rank's arguments, then the FROM's, then the reader.
 */
const listedColumns = (rank: ReachSql.RankSql): string =>
  "SELECT v.repo_id AS repoId, v.number, v.kind, v.state, v.title, v.author_id AS authorId, " +
  "v.author_relation AS authorRelation, v.involved, v.updated_at AS updatedAt, v.comments, v.pull, " +
  "(SELECT json_group_array(json_object('name', l.name, 'color', l.color)) FROM " +
  LIVE_LABELS +
  ") AS labels, v.created_at AS createdAt, v.closed_at AS closedAt, " +
  "v.merged_at AS mergedAt, q.state AS queueState, q.enqueued_at AS queuedAt, " +
  "CASE WHEN q.number IS NULL THEN NULL ELSE (SELECT COUNT(*) FROM review_queue a " +
  "WHERE a.repo_id = q.repo_id AND a.base = q.base AND a.seq <= q.seq) END AS queuePosition, COALESCE((SELECT " +
  rank.sql +
  " FROM repos AS r WHERE r.repo_id = v.repo_id), 0) AS rank, " +
  "v.waiting_since AS waitingSince, mv.state AS myState, mv.revision AS myRevision ";

/** The reader's verdict and the queue entry, for listedColumns: binds the reader. */
const LISTED_JOINS =
  "LEFT JOIN review_verdicts AS mv ON mv.repo_id = v.repo_id AND mv.number = v.number AND mv.account_id = ? " +
  "LEFT JOIN review_queue AS q ON q.repo_id = v.repo_id AND q.number = v.number";

/** One person's entry with the person's rows, for a list read from them (personOf). */
const PERSON_FROM =
  "FROM review_people AS p CROSS JOIN reviews AS v ON v.repo_id = p.repo_id AND v.number = p.number ";

/** The person's open entries among their rows (review_people_waiting): binds the account, then the roles. */
const PERSON_WHERE = [
  "p.account_id = ?",
  "p.waiting_since IS NOT NULL",
  "p.roles & ? != 0",
];

/** One page of a review list: its filters, reader, order and place. */
interface ReviewPage extends ReviewFilters {
  /** The reader, whose own verdict each row carries; null: none. */
  readonly self: number | null;
  readonly after: ReviewKeyset | null;
  readonly order: ReviewOrder;
  readonly rank: ReachSql.RankSql;
  readonly limit: number;
}

/** An order's columns, after `row` ("v.", or a walk's own), as ORDER BY takes them. */
const orderBy = (order: ReviewOrder, row: string): string => {
  const { column, desc } = ORDERS[order];
  return (column === "number" ? [column] : [column, "repo_id", "number"])
    .map((c) => row + c + (desc ? " DESC" : ""))
    .join(", ");
};

/**
 * What keeps a list past `after` in its order. In one repository its id settles no tie, and naming it
 * would keep the number out of the index's range.
 */
function pastKeyset(
  q: Pick<ReviewPage, "repoId" | "order">,
  after: ReviewKeyset,
  row: string,
): { readonly where: string; readonly args: readonly number[] } {
  const { column, desc } = ORDERS[q.order];
  const keys: [string, number][] =
    column === "number"
      ? [[column, after.number]]
      : [
          [column, after.key],
          ...(q.repoId === null
            ? [["repo_id", after.repoId] satisfies [string, number]]
            : []),
          ["number", after.number],
        ];
  return {
    where:
      "(" +
      keys.map(([c]) => row + c).join(", ") +
      (desc ? ") < (" : ") > (") +
      keys.map(() => "?").join(", ") +
      ")",
    args: keys.map(([, value]) => value),
  };
}

/**
 * The most rows of its order one statement walks past (#489). The page's filters apply to what the
 * walk yields, so a filter that matches few reads this many at most, however large the repository:
 * where it ends (walkEnd) is where the next step resumes.
 */
const WALK = 500;

/**
 * How far a page's statement walks its order: WALK, but for one person's waiting list, read from their
 * own rows. A search whose own index names few entries is read from those instead (namedKeys).
 */
function walkOf(q: ReviewPage): number | null {
  // Someone who doesn't read every repository here waits on no walk that passes others' entries: the
  // Tenant's open pull requests, by their own index, those of `within` alone yielded.
  return q.order === "waiting" && (q.within !== null || personOf(q) !== null)
    ? null
    : WALK;
}

/** The most entries a search's own index may name for a page to be read from them alone (#489). */
const FEW = 1000;

/**
 * The entries a search's own index names, where it has one its order's walk can't use: its words
 * (reviews_words), a parent's or a repository's sub-issues, an author's open pull requests, a person's
 * entries (#359; for author: or involves:, #580), or a type across repositories (reviews_type).
 * Undefined where it has none.
 */
function namedBy(
  q: ReviewFilters,
  people: boolean,
):
  | {
      readonly select: string;
      /** The same entries from the index alone, where `select` joins them to their rows. */
      readonly count?: string | undefined;
      readonly args: readonly (number | string)[];
    }
  | undefined {
  const n = q.narrow;
  // In one repository, in those a reader reads, or in all.
  const inRepo = (column: string): string =>
    q.repoId !== null
      ? ` AND ${column} = ?`
      : q.within !== null
        ? ` AND ${column} IN (SELECT value FROM json_each(?))`
        : "";
  const repo: (number | string)[] =
    q.repoId !== null
      ? [q.repoId]
      : q.within !== null
        ? [JSON.stringify(q.within)]
        : [];
  // The issues a search is held to (blocked-by:, blocking:), found by their keys: with words, those
  // of them that hold the words.
  if (n.among !== undefined) {
    const select =
      "SELECT v.rowid AS id FROM json_each(?) AS a CROSS JOIN reviews AS v " +
      "ON v.repo_id = a.value ->> 0 AND v.number = a.value ->> 1";
    const among = JSON.stringify(n.among);
    return q.match === null
      ? { select, args: [among] }
      : {
          select: `SELECT rowid AS id FROM reviews_words WHERE reviews_words MATCH ? AND rowid IN (${select})`,
          args: [q.match, among],
        };
  }
  // The words' index, the types' and an author's open ones hold no repository, so how many they name
  // takes in entries a reader mayn't read: they're for one who reads them all.
  if (q.match !== null && q.within === null)
    return {
      select:
        "SELECT rowid AS id FROM reviews_words WHERE reviews_words MATCH ?",
      args: [q.match],
    };
  // A parent's sub-issues, or a repository's sub-issues (reviews_parent).
  if (q.repoId !== null && n.parent !== undefined)
    return {
      select:
        "SELECT rowid AS id FROM reviews WHERE repo_id = ? AND parent = ?",
      args: [q.repoId, n.parent],
    };
  if (q.repoId !== null && n.hasParent === true)
    return {
      select:
        "SELECT rowid AS id FROM reviews WHERE repo_id = ? AND parent IS NOT NULL",
      args: [q.repoId],
    };
  // The issues that are blocked, or that block one (reviews_blocked, reviews_blocking).
  const flag =
    n.blocked === true
      ? "blocked"
      : n.blocking === true
        ? "blocking"
        : undefined;
  if (flag !== undefined)
    return {
      select:
        `SELECT rowid AS id FROM reviews INDEXED BY reviews_${flag} WHERE ${flag} = 1` +
        inRepo("repo_id"),
      args: repo,
    };
  // An author's open pull requests (reviews_author_open).
  const author = q.authorId ?? n.authorId;
  if (
    author !== undefined &&
    q.kind === "pull" &&
    q.state === "open" &&
    q.within === null
  )
    return {
      select:
        "SELECT rowid AS id FROM reviews WHERE author_id = ? AND kind = 'pull' AND state = 'open'",
      args: [author],
    };
  // A person's own entries (reviews_author), and for involves: those they're assigned, asked to
  // review, mentioned in or commented on (review_people_account), in one repository or all.
  if (q.repoId === null && q.within === null && n.type !== undefined)
    return {
      select:
        "SELECT rowid AS id FROM reviews WHERE type_id IN (SELECT type_id FROM issue_types WHERE name = ? COLLATE NOCASE)",
      args: [n.type],
    };
  // Whom it's assigned to, asks for a review, mentions or has a comment from (review_people_account):
  // every entry the person is on, and the page's own conditions keep the part asked for. Their part isn't
  // in the index, so asking it here could read all of a busy person's rows to find a few. Counted from
  // the index alone, so this comes before the walk, which it saves (#359).
  const person = people ? null : personOf(q);
  if (person !== null)
    return {
      select:
        "SELECT v.rowid AS id FROM review_people AS p CROSS JOIN reviews AS v " +
        "ON v.repo_id = p.repo_id AND v.number = p.number WHERE p.account_id = ?" +
        inRepo("p.repo_id"),
      count:
        "SELECT 1 FROM review_people WHERE account_id = ?" + inRepo("repo_id"),
      args: [person.accountId, ...repo],
    };
  // Only once the order's walk has come back short: a person's entries are often many, and the walk
  // finds them sooner than the index could say so.
  if (!people) return undefined;
  if (n.involvesId !== undefined)
    return {
      select:
        "SELECT rowid AS id FROM reviews INDEXED BY reviews_author WHERE author_id = ?" +
        inRepo("repo_id") +
        " UNION SELECT v.rowid AS id FROM review_people AS p CROSS JOIN reviews AS v " +
        "ON v.repo_id = p.repo_id AND v.number = p.number WHERE p.account_id = ?" +
        inRepo("p.repo_id") +
        " AND p.roles & ? != 0",
      args: [
        n.involvesId,
        ...repo,
        n.involvesId,
        ...repo,
        ASSIGNED | REQUESTED | MENTIONED | COMMENTED,
      ],
    };
  if (author !== undefined)
    return {
      select:
        "SELECT rowid AS id FROM reviews INDEXED BY reviews_author WHERE author_id = ?" +
        inRepo("repo_id"),
      args: [author, ...repo],
    };
  return undefined;
}

/** An order's comparison of two entries' places in it. */
const ORDERED: Readonly<
  Record<
    Exclude<ReviewOrder, "waiting">,
    (a: ReviewUpdated, b: ReviewUpdated) => number
  >
> = {
  updated: (a, b) => newestFirst(a, b),
  "updated-asc": (a, b) => newestFirst(b, a),
  "created-desc": (a, b) => b.number - a.number,
  "created-asc": (a, b) => a.number - b.number,
};

/**
 * A search whose own index (namedBy) names at most FEW entries: those that match its filters on
 * repositories the reader sees, in the page's order past `after`, read from them alone and sorted
 * here, as personUpdated sorts (a sort in SQL is billed as its rows read again). Undefined when the
 * index names more, so the page walks its order instead, or the search has no such index.
 */
function namedKeys(
  sql: SqlStorage,
  q: ReviewFilters & {
    readonly order: ReviewOrder;
    readonly after: ReviewKeyset | null;
    readonly rank: ReachSql.RankSql;
    readonly granted: readonly number[] | null;
    /** A person's own entries for author: or involves:, read after a walk came back short. */
    readonly people: boolean;
  },
): ReviewUpdated[] | undefined {
  const { order } = q;
  if (order === "waiting") return undefined;
  const named = namedBy(q, q.people);
  if (named === undefined) return undefined;
  // Too many, learned from the index alone: its first FEW + 1 entries, none joined to its row.
  const [counted] = sql
    .exec<{ readonly n: number }>(
      `SELECT COUNT(*) AS n FROM (${named.count ?? named.select} LIMIT ?)`,
      ...named.args,
      FEW + 1,
    )
    .toArray();
  if (counted === undefined || counted.n > FEW) return undefined;
  // Its words are asked of each entry, but where their index named them.
  const { where, args } = reviewsWhere(
    {
      ...q,
      match: q.within !== null && q.narrow.among === undefined ? q.match : null,
    },
    // The index was read in `within` alone, but for the entries `among` names.
    q.within !== null && q.narrow.among === undefined,
  );
  // Those of `within` were ranked to be there.
  if (q.repoId === null && q.within === null) {
    where.push(
      "COALESCE((SELECT " +
        q.rank.sql +
        " FROM repos AS r WHERE r.repo_id = v.repo_id), 0) > 0",
    );
    args.push(...q.rank.args);
    if (q.granted !== null) {
      where.push("v.repo_id IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(q.granted));
    }
  }
  // Each entry the index names, and whether it matches.
  const rows = sql
    .exec<ReviewUpdated & { readonly keep: number }>(
      "SELECT v.repo_id AS repoId, v.number, v.updated_at AS updatedAt, " +
        (where.length === 0
          ? "1"
          : "CASE WHEN " + where.join(" AND ") + " THEN 1 ELSE 0 END") +
        " AS keep " +
        `FROM (${named.select} LIMIT ?) AS f CROSS JOIN reviews AS v ON v.rowid = f.id`,
      ...args,
      ...named.args,
      FEW,
    )
    .toArray();
  const before = ORDERED[order];
  const after = q.after;
  const from: ReviewUpdated | null =
    after === null
      ? null
      : {
          repoId: after.repoId,
          number: after.number,
          updatedAt: ORDERS[order].column === "updated_at" ? after.key : 0,
        };
  return rows
    .filter((r) => r.keep === 1)
    .map(({ repoId, number, updatedAt }) => ({ repoId, number, updatedAt }))
    .filter((k) => from === null || before(from, k) < 0)
    .sort(before);
}

/**
 * The walk of a page's order from past `after`: its index's own conditions only, so each row it reads
 * is one it yields. In the update order, both kinds are each kind's walk (reviews_repo_updated in one
 * repository, reviews_kind_updated across them) merged as they're read. The longest waiting walks
 * reviews_waiting, and a created order one repository's key.
 */
function walkSelect(
  q: Pick<ReviewPage, "repoId" | "kind" | "order" | "after" | "narrow">,
  columns: string,
): { readonly select: string; readonly args: readonly (number | string)[] } {
  const { column } = ORDERS[q.order];
  const where: string[] = [];
  const args: (number | string)[] = [];
  if (q.order === "waiting") where.push("v.kind = 'pull'", "v.state = 'open'");
  else if (q.repoId !== null) {
    where.push("v.repo_id = ?");
    args.push(q.repoId);
  }
  if (q.after !== null) {
    const past = pastKeyset(q, q.after, "v.");
    where.push(past.where);
    args.push(...past.args);
  }
  if (column === "updated_at")
    rangeWhere(where, args, "v.updated_at", q.narrow.updated);
  const one = (kind: Reviews.Entry["kind"] | null): string =>
    "SELECT " +
    columns +
    " FROM reviews AS v WHERE " +
    [...(kind === null ? [] : [`v.kind = '${kind}'`]), ...where, "1"].join(
      " AND ",
    );
  if (column !== "updated_at") return { select: one(null), args };
  if (q.kind !== null) return { select: one(q.kind), args };
  return {
    select: `${one("issue")} UNION ALL ${one("pull")}`,
    args: [...args, ...args],
  };
}

/** A walk's columns: its row and its place in any order. */
const WALKED =
  "v.rowid AS id, v.updated_at, v.waiting_since, v.repo_id, v.number";

/**
 * The page's rows as its walk yields them, at most `limit` (-1: all), for its filters to apply to.
 * The walk's LIMIT is also what keeps SQLite from moving the filters inside it.
 */
function walked(
  q: ReviewPage,
  limit: number,
): { readonly from: string; readonly args: readonly (number | string)[] } {
  const { select, args } = walkSelect(q, WALKED);
  return {
    from:
      `FROM (${select} ORDER BY ${orderBy(q.order, "")} LIMIT ${String(limit)}) AS k ` +
      "CROSS JOIN reviews AS v ON v.rowid = k.id ",
    args,
  };
}

/**
 * Where a walk of `n` rows from past `after` ends, as the order's keyset: undefined when fewer than
 * `n` are left, so the walk reached the end. It reads `n` rows of the walk's index.
 */
function walkEnd(
  sql: SqlStorage,
  q: Pick<ReviewPage, "repoId" | "kind" | "order" | "after" | "narrow">,
  n: number,
): ReviewKeyset | undefined {
  const { select, args } = walkSelect(q, WALKED);
  const [row] = sql
    .exec<{
      readonly updated_at: number;
      readonly waiting_since: number | null;
      readonly repo_id: number;
      readonly number: number;
    }>(
      `${select} ORDER BY ${orderBy(q.order, "")} LIMIT 1 OFFSET ?`,
      ...args,
      n - 1,
    )
    .toArray();
  if (row === undefined) return undefined;
  const { column } = ORDERS[q.order];
  return {
    key:
      column === "number"
        ? row.number
        : column === "waiting_since"
          ? (row.waiting_since ?? 0)
          : row.updated_at,
    repoId: row.repo_id,
    number: row.number,
  };
}

/** A page of reviews in its order, filtered in SQL, each with the reader's rank. */
function reviewsPage(sql: SqlStorage, q: ReviewPage): ReviewRow[] {
  const waiting = q.order === "waiting";
  // The longest waiting of one person's: walked from their own rows, so a page reads a page and
  // one more however many other pull requests are open. (Their newest first: personUpdated.)
  const person = waiting ? personOf(q) : null;
  const { where, args } = reviewsWhere(person?.rest ?? q);
  const limit = walkOf(q);
  const both = limit === null ? null : walked(q, limit);
  const from =
    both?.from ??
    (person === null
      ? "FROM reviews AS v INDEXED BY reviews_waiting "
      : PERSON_FROM);
  const row = both !== null ? "k." : person !== null ? "p." : "v.";
  if (person !== null) {
    where.unshift(...PERSON_WHERE);
    args.unshift(person.accountId, person.roles);
  }
  if (q.after !== null && both === null) {
    const past = pastKeyset(q, q.after, row);
    where.push(past.where);
    args.push(...past.args);
  }
  return sql
    .exec<ReviewRow>(
      listedColumns(q.rank) +
        from +
        LISTED_JOINS +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        ` ORDER BY ${orderBy(q.order, row)} LIMIT ?`,
      ...q.rank.args,
      ...(both?.args ?? []),
      q.self ?? 0,
      ...args,
      q.limit,
    )
    .toArray();
}

/** An entry walkReadable came to: its rowid, for its filters to be asked of it. */
type ReviewWalked = ReviewUpdated & { readonly id: number };

/** The most one stream of walkReadable reads at a time. */
const STREAM = 100;

/**
 * The entries of the repositories a reader reads (`streams`: each with the kinds they read there), in the
 * page's order past `after`: each repository's and kind's own index (a created order: the one
 * repository's key), merged here as they're asked for. Two are read of each at first and twice as many
 * each time one runs out, so many repositories cost little more than one. Nothing outside `streams` is
 * read, so neither what comes nor where it ends says anything of it.
 */
function* walkReadable(
  sql: SqlStorage,
  q: {
    readonly streams: readonly {
      readonly repoId: number;
      readonly kind: Reviews.Entry["kind"];
    }[];
    readonly order: Exclude<ReviewOrder, "waiting">;
    readonly after: ReviewKeyset | null;
    readonly updated: Reviews.Range | undefined;
  },
): Generator<ReviewWalked, undefined> {
  const { column, desc } = ORDERS[q.order];
  const before = ORDERED[q.order];
  const read = (
    s: (typeof q.streams)[number],
    after: ReviewKeyset | null,
    limit: number,
  ): ReviewWalked[] => {
    const where = ["v.repo_id = ?", "v.kind = ?"];
    const args: (number | string)[] = [s.repoId, s.kind];
    if (after !== null) {
      const past = pastKeyset({ repoId: null, order: q.order }, after, "v.");
      where.push(past.where);
      args.push(...past.args);
    }
    if (column === "updated_at")
      rangeWhere(where, args, "v.updated_at", q.updated);
    const dir = desc ? " DESC" : "";
    return sql
      .exec<ReviewWalked>(
        "SELECT v.rowid AS id, v.repo_id AS repoId, v.number, v.updated_at AS updatedAt FROM reviews AS v WHERE " +
          where.join(" AND ") +
          " ORDER BY " +
          (column === "number" ? "" : `v.updated_at${dir}, `) +
          `v.number${dir} LIMIT ?`,
        ...args,
        limit,
      )
      .toArray();
  };
  const open = q.streams.map((s) => ({
    s,
    size: q.streams.length === 1 ? STREAM : 2,
    rows: new Array<ReviewWalked>(),
    at: 0,
    after: q.after,
    ended: false,
  }));
  for (;;) {
    let next: (typeof open)[number] | undefined;
    let first: ReviewWalked | undefined;
    for (const o of open) {
      if (o.at === o.rows.length && !o.ended) {
        o.rows = read(o.s, o.after, o.size);
        o.at = 0;
        o.ended = o.rows.length < o.size;
        o.size = Math.min(STREAM, o.size * 2);
        const last = o.rows.at(-1);
        if (last !== undefined) o.after = keysetIn(q.order, last);
      }
      const head = o.rows[o.at];
      if (head === undefined) continue;
      if (first === undefined || before(head, first) < 0) {
        first = head;
        next = o;
      }
    }
    if (next === undefined || first === undefined) return undefined;
    next.at++;
    yield first;
  }
}

/** An entry's keyset in an order (all but the longest waiting's). */
const keysetIn = (
  order: Exclude<ReviewOrder, "waiting">,
  r: ReviewUpdated,
): ReviewKeyset => ({
  key: ORDERS[order].column === "number" ? r.number : r.updatedAt,
  repoId: r.repoId,
  number: r.number,
});

/** Those of `entries` that match the filters, in their order. walkReadable held them to `within` already. */
function matching(
  sql: SqlStorage,
  q: ReviewFilters,
  entries: readonly ReviewWalked[],
): ReviewWalked[] {
  const { where, args } = reviewsWhere(q, true);
  if (where.length === 0) return [...entries];
  const kept = new Set(
    sql
      .exec<{ readonly id: number }>(
        "SELECT v.rowid AS id FROM json_each(?) AS k CROSS JOIN reviews AS v ON v.rowid = k.value WHERE " +
          where.join(" AND "),
        JSON.stringify(entries.map((e) => e.id)),
        ...args,
      )
      .toArray()
      .map((r) => r.id),
  );
  return entries.filter((e) => kept.has(e.id));
}

/** An entry's place in the update order. */
type ReviewUpdated = {
  readonly repoId: number;
  readonly number: number;
  readonly updatedAt: number;
};

/** Newest update first, then the higher repository and number: the update order's keyset. */
const newestFirst = (a: ReviewUpdated, b: ReviewUpdated): number =>
  b.updatedAt !== a.updatedAt
    ? b.updatedAt - a.updatedAt
    : b.repoId !== a.repoId
      ? b.repoId - a.repoId
      : b.number - a.number;

/**
 * One person's open pull requests that match the filters, newest update first, past `after`; null
 * when the list isn't one person's open pull requests (personOf), which walks the Tenant's instead.
 * Read from the person's own rows by review_people_waiting with no ORDER BY and sorted here: a sort
 * in SQL is billed as its rows read again (the wiki's What-githost-may-cost, rule 4), and here it costs nothing. So the
 * read is bounded by what the person is on, however many other pull requests are open, and stops at
 * `cap`: `capped` says more matched, as search's own cap does, and those read are the index's first
 * (the longest waiting).
 */
function personUpdated(
  sql: SqlStorage,
  q: ReviewFilters & {
    readonly after: ReviewKeyset | null;
    readonly cap: number;
  },
): { readonly keys: ReviewUpdated[]; readonly capped: boolean } | null {
  if (q.state !== "open" || q.kind !== "pull") return null;
  const person = personOf(q);
  if (person === null) return null;
  const { where, args } = reviewsWhere(person.rest);
  where.unshift(...PERSON_WHERE);
  args.unshift(person.accountId, person.roles);
  if (q.after !== null) {
    where.push("(v.updated_at, v.repo_id, v.number) < (?, ?, ?)");
    args.push(q.after.key, q.after.repoId, q.after.number);
  }
  const rows = sql
    .exec<ReviewUpdated>(
      "SELECT v.repo_id AS repoId, v.number, v.updated_at AS updatedAt " +
        PERSON_FROM +
        "WHERE " +
        where.join(" AND ") +
        " LIMIT ?",
      ...args,
      q.cap + 1,
    )
    .toArray();
  return {
    keys: rows.slice(0, q.cap).sort(newestFirst),
    capped: rows.length > q.cap,
  };
}

/**
 * The entries `keys` names, as reviewsPage lists them, in the keys' order: one bound argument
 * however many (DO SQL takes at most 100 a statement), a row of json_each's and the entry's each.
 */
function reviewsByKeys(
  sql: SqlStorage,
  q: {
    /** The reader, whose own verdict each row carries; null: none. */
    readonly self: number | null;
    readonly rank: ReachSql.RankSql;
    readonly keys: readonly ReviewUpdated[];
  },
): ReviewRow[] {
  if (q.keys.length === 0) return [];
  const rows = sql
    .exec<ReviewRow>(
      listedColumns(q.rank) +
        "FROM json_each(?) AS k CROSS JOIN reviews AS v ON v.repo_id = json_extract(k.value, '$[0]') " +
        "AND v.number = json_extract(k.value, '$[1]') " +
        LISTED_JOINS,
      ...q.rank.args,
      JSON.stringify(q.keys.map((k) => [k.repoId, k.number])),
      q.self ?? 0,
    )
    .toArray();
  const at = new Map(rows.map((r) => [r.repoId + "/" + r.number, r]));
  return q.keys.flatMap((k) => at.get(k.repoId + "/" + k.number) ?? []);
}

/**
 * How many entries match the filters on repositories the reader sees (rank above 0, and among
 * `granted` when a token limits them), counting at most `cap` + 1. Where the list walks its
 * order (walkOf), it counts among the first `cap` rows of the walk: `cut` says the walk went on past
 * them, so the caller says "at least", as it does past `cap`. One repository has one rank, so it's
 * worked out once, not again for each match.
 */
function reviewsCount(
  sql: SqlStorage,
  q: ReviewFilters & {
    readonly order: ReviewOrder;
    readonly rank: ReachSql.RankSql;
    readonly granted: readonly number[] | null;
    readonly cap: number;
  },
): { readonly n: number; readonly cut: boolean } {
  const { where, args } = reviewsWhere(q);
  // Those of `within` were ranked to be there.
  if (q.repoId === null && q.within === null) {
    where.push(
      "COALESCE((SELECT " +
        q.rank.sql +
        " FROM repos AS r WHERE r.repo_id = v.repo_id), 0) > 0",
    );
    args.push(...q.rank.args);
    // One bound argument however many: DO SQL takes at most 100 a statement.
    if (q.granted !== null) {
      where.push("v.repo_id IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(q.granted));
    }
  } else if (q.repoId !== null) {
    if (q.granted !== null && !q.granted.includes(q.repoId))
      return { n: 0, cut: false };
    const [repo] = sql
      .exec<{ readonly rank: number }>(
        "SELECT " + q.rank.sql + " AS rank FROM repos AS r WHERE r.repo_id = ?",
        ...q.rank.args,
        q.repoId,
      )
      .toArray();
    if (repo === undefined || repo.rank <= 0) return { n: 0, cut: false };
  }
  const page = { ...q, after: null, self: null, limit: q.cap };
  if (walkOf(page) !== WALK) {
    const row = sql
      .exec<{ readonly n: number }>(
        "SELECT COUNT(*) AS n FROM (SELECT 1 FROM reviews AS v WHERE " +
          where.join(" AND ") +
          " LIMIT ?)",
        ...args,
        q.cap + 1,
      )
      .toArray()[0];
    return { n: row?.n ?? 0, cut: false };
  }
  // The walk's first cap + 1 rows, read where they are, and those of them that match: more walked than
  // cap is a walk cut short, so the count says "at least".
  const walk = walkSelect(page, "v.rowid AS rowid, v.*");
  const row = sql
    .exec<{ readonly walked: number; readonly n: number }>(
      "SELECT COUNT(*) AS walked, COUNT(CASE WHEN " +
        (where.length === 0 ? "1" : where.join(" AND ")) +
        " THEN 1 END) AS n FROM (" +
        walk.select +
        ` ORDER BY ${orderBy(page.order, "")} LIMIT ?) AS v`,
      ...args,
      ...walk.args,
      q.cap + 1,
    )
    .toArray()[0];
  return {
    n: Math.min(row?.n ?? 0, q.cap),
    cut: (row?.walked ?? 0) > q.cap,
  };
}

/**
 * A search's words for MATCH, each quoted so FTS5's syntax in them is only text (at most
 * MAX_WORDS), the last one a prefix when `prefix` ("tid" finds "tide"); null when there are none,
 * so the list doesn't search. `within`: in those columns alone (in:title, in:body, in:comments);
 * empty, all three.
 */
function matchOf(
  q: string,
  prefix = false,
  within: readonly Reviews.TextIn[] = [],
): string | null {
  const words = q
    .split(/\s+/)
    .filter((w) => w !== "")
    .slice(0, MAX_WORDS)
    .map((w) => '"' + w.replace(/"/g, '""') + '"');
  if (words.length === 0) return null;
  const all = words.join(" ") + (prefix ? "*" : "");
  const columns = new Set(within);
  return columns.size === 0 || columns.size === Reviews.TEXT_IN.length
    ? all
    : "{" + [...columns].sort().join(" ") + "} : (" + all + ")";
}

const MAX_WORDS = 16;

/** Where a walk of the old entries stopped: past this key of reviews_kind_updated. */
interface PruneWalk {
  readonly kind: Reviews.Entry["kind"];
  readonly updatedAt: number;
  readonly id: number;
}

/** The kinds in the order reviews_kind_updated holds them. */
const PRUNE_KINDS: readonly Reviews.Entry["kind"][] = ["issue", "pull"];

/**
 * One page of the walk of entries last updated before `cutoff`, open ones too, from past `after` (else
 * the start): at most `limit` of them read, and the closed and merged among them deleted. No index says
 * which are closed, since every close would write it, so the walk reads the open ones as it passes:
 * a page a turn, however many there are. Where it stopped, or null when it reached the end.
 */
function pruneClosed(
  sql: SqlStorage,
  cutoff: number,
  after: PruneWalk | undefined,
  limit: number,
): { readonly gone: number; readonly after: PruneWalk | null } {
  const gone: { id: number; repoId: number; number: number }[] = [];
  let last: PruneWalk | null = null;
  let left = limit;
  for (const kind of PRUNE_KINDS) {
    if (
      after !== undefined &&
      PRUNE_KINDS.indexOf(kind) < PRUNE_KINDS.indexOf(after.kind)
    )
      continue;
    const from = after?.kind === kind ? after : { updatedAt: -1, id: -1 };
    // One kind at a time: (updated_at, rowid) is then the index's own range, read from where it stopped.
    const rows = sql
      .exec<{
        id: number;
        updatedAt: number;
        state: string;
        repoId: number;
        number: number;
      }>(
        "SELECT rowid AS id, updated_at AS updatedAt, state, repo_id AS repoId, number FROM reviews " +
          "WHERE kind = ? AND updated_at < ? AND (updated_at, rowid) > (?, ?) ORDER BY updated_at, rowid LIMIT ?",
        kind,
        cutoff,
        from.updatedAt,
        from.id,
        left,
      )
      .toArray();
    for (const r of rows)
      if (r.state === "closed" || r.state === "merged") gone.push(r);
    const end = rows.at(-1);
    if (end !== undefined)
      last = { kind, updatedAt: end.updatedAt, id: end.id };
    left -= rows.length;
    if (left === 0) break;
  }
  if (gone.length > 0) {
    const ids = JSON.stringify(gone.map((r) => r.id));
    const keys = JSON.stringify(gone.map((r) => [r.repoId, r.number]));
    sql.exec(
      "DELETE FROM reviews_words WHERE rowid IN (SELECT value FROM json_each(?))",
      ids,
    );
    for (const table of [
      "review_verdicts",
      "review_people",
      "review_labels",
      "review_queue",
    ])
      sql.exec(
        "DELETE FROM " +
          table +
          " WHERE (repo_id, number) IN (SELECT value ->> 0, value ->> 1 FROM json_each(?))",
        keys,
      );
    sql.exec(
      "DELETE FROM reviews WHERE rowid IN (SELECT value FROM json_each(?))",
      ids,
    );
  }
  return { gone: gone.length, after: left === 0 ? last : null };
}

/** What an account opened, as SQL answers it: a row type, as exec wants one. */
type OpenedRow = {
  readonly accountId: number;
  readonly repoId: number;
  readonly number: number;
  readonly kind: "issue" | "pull";
  readonly title: string;
  readonly at: number;
};

/**
 * An account's newest open pull request, or else the newest it opened in the newest repository it opened anything in:
 * one row of an index each, however much it opened.
 */
function newestOpenedBy(
  sql: SqlStorage,
  authorId: number,
): OpenedRow | undefined {
  const newest = (from: string): OpenedRow | undefined =>
    sql
      .exec<OpenedRow>(
        "SELECT author_id AS accountId, repo_id AS repoId, number, kind, title, created_at AS at FROM reviews " +
          from +
          " LIMIT 1",
        authorId,
      )
      .toArray()[0];
  return (
    newest(
      "INDEXED BY reviews_author_open WHERE author_id = ? AND kind = 'pull' AND state = 'open' ORDER BY updated_at DESC",
    ) ??
    newest(
      "INDEXED BY reviews_author WHERE author_id = ? ORDER BY repo_id DESC, rowid DESC",
    )
  );
}

/** A pull request that waits on reviewers, as SQL answers it: a row type, as exec wants one. */
type UnaskedRow = {
  readonly accountId: number;
  readonly repoId: number;
  readonly number: number;
  readonly title: string;
  readonly since: number;
};

/** How many of an account's newest open pull requests are looked at for one that nobody was asked to look at. */
const UNASKED_LOOK = 4;

/**
 * Of an account's newest open pull requests, the newest that's ready for somebody to look at, with nobody asked and
 * nobody having looked by themselves (Pulls.waitingOn: it waits on reviewers, and there are none), however long ago
 * (githost#1113). Never one in a merge queue: it's on its way in.
 */
function newestUnasked(
  sql: SqlStorage,
  authorId: number,
): UnaskedRow | undefined {
  return sql
    .exec<UnaskedRow>(
      "SELECT accountId, repoId, number, title, since FROM (" +
        "SELECT author_id AS accountId, repo_id AS repoId, number, title, waiting_since AS since, updated_at, " +
        "json_extract(pull, '$.waitingOn') AS waits FROM reviews INDEXED BY reviews_author_open " +
        "WHERE author_id = ? AND kind = 'pull' AND state = 'open' " +
        "ORDER BY updated_at DESC LIMIT ?) AS v " +
        "WHERE json_extract(waits, '$.kind') = 'reviewers' AND json_array_length(waits, '$.accounts') = 0 " +
        "AND coalesce(json_extract(waits, '$.teams'), 0) = 0 " +
        "AND NOT EXISTS (SELECT 1 FROM review_queue AS q WHERE q.repo_id = v.repoId AND q.number = v.number) " +
        "ORDER BY updated_at DESC LIMIT 1",
      authorId,
      UNASKED_LOOK,
    )
    .toArray()[0];
}

/**
 * Whose open pull requests a person hears of: all there are, in their own repositories, or in an organization's those whose
 * agents answer to them (`author_head`).
 */
type Whose = "all" | "head";

const OPEN_OF: Readonly<Record<Whose, string>> = {
  all: "FROM reviews INDEXED BY reviews_waiting WHERE kind = 'pull' AND state = 'open' ",
  head:
    "FROM reviews INDEXED BY reviews_head_waiting " +
    "WHERE author_head = ? AND kind = 'pull' AND state = 'open' ",
};

/** A pull request that waits only to be merged, as SQL answers it: a row type, as exec wants one. */
type ToMergeRow = UnaskedRow & {
  /** Whoever approved it, by account id, as JSON; none named for one in conflict, which waits on its author. */
  readonly approvers: string;
  /** Where it conflicts with its base: 1 for one that was approved, 2 for one that only waits for the owner's review; 0 for any other. */
  readonly conflicts: number;
};

/**
 * How many open pull requests are looked at for the ones that only wait to be merged: those whose wait began last. An
 * account with more of them open that have waited less long for something else doesn't hear of one from before.
 */
const TO_MERGE_LOOK = 40;

/**
 * Whether one was handed over and conflicts with its base since: 1 for one that was approved, 2 for one a person was asked
 * to review, 0 for any other. It binds the person and REQUESTED.
 */
const HANDED_OVER_IN_CONFLICT =
  "CASE WHEN json_extract(pull, '$.waitingOn.kind') = 'author' AND json_extract(pull, '$.draft') = 0 " +
  "AND json_extract(pull, '$.mergeable') = 'conflicting' THEN " +
  "CASE WHEN json_extract(pull, '$.reviewState') = 'approved' THEN 1 " +
  "WHEN json_extract(pull, '$.reviewState') <> 'changes_requested' AND EXISTS (SELECT 1 FROM review_people AS p " +
  "WHERE p.repo_id = reviews.repo_id AND p.number = reviews.number AND p.account_id = ? AND p.roles & ? <> 0) " +
  "THEN 2 ELSE 0 END ELSE 0 END ";

/**
 * The agents' pull requests that are approved and wait for whoever merges them since `before` or earlier, the latest first
 * (githost#1197): Pulls.waitingOn, which waits on the author instead for a draft, a conflict or a failing required
 * check. Never one that only somebody without a role there approved, who isn't among its approvers, so a stranger's
 * agents put nothing before anybody. Nor one in a merge queue: it's on its way in. And those handed over that conflict
 * with their base since, approved or with `owner` asked for a review: finished work that whoever merged the other one
 * would otherwise never hear of again.
 */
function selectToMerge(
  sql: SqlStorage,
  owner: number,
  before: number,
  of: Whose = "all",
): readonly ToMergeRow[] {
  return sql
    .exec<ToMergeRow>(
      "SELECT accountId, repoId, number, title, since, conflicts, " +
        "CASE conflicts WHEN 0 THEN json_extract(waits, '$.accounts') ELSE '[]' END AS approvers FROM (" +
        "SELECT author_id AS accountId, repo_id AS repoId, number, title, waiting_since AS since, " +
        "json_extract(pull, '$.waitingOn') AS waits, " +
        HANDED_OVER_IN_CONFLICT +
        "AS conflicts " +
        OPEN_OF[of] +
        "AND waiting_since <= ? " +
        "ORDER BY waiting_since DESC LIMIT ?) AS v " +
        "WHERE accountId >= ? AND (conflicts > 0 OR (json_extract(waits, '$.kind') = 'merger' " +
        "AND json_array_length(waits, '$.accounts') > 0)) " +
        "AND NOT EXISTS (SELECT 1 FROM review_queue AS q WHERE q.repo_id = v.repoId AND q.number = v.number) " +
        "ORDER BY since DESC",
      owner,
      REQUESTED,
      ...(of === "head" ? [owner] : []),
      before,
      TO_MERGE_LOOK,
      AGENT_IDS,
    )
    .toArray();
}

/** A pull request that stands still, as SQL answers it: a row type, as exec wants one. */
type StillRow = UnaskedRow & {
  /** Whose move it is, as Pulls.waitingOn has it: its kind, and the accounts as JSON. */
  readonly kind: string;
  readonly accounts: string;
  /** It conflicts with its base, and it was asked for changes: 1 or 0. */
  readonly inConflict: number;
  readonly sentBack: number;
};

/**
 * The agents' open pull requests whose wait began between `after` and `before`, and that nothing has happened on since `before`,
 * the latest first (githost#1197), of the TO_MERGE_LOOK whose wait began last by then. Never a draft, one in a merge queue, one that
 * waits for `owner`, whom that is said to elsewhere, or one selectToMerge has: approved, or handed over and in conflict. One in
 * conflict that nobody was asked about, or that was sent back, is here: its agent isn't woken for it, so nobody else would say so.
 */
function selectStill(
  sql: SqlStorage,
  owner: number,
  after: number,
  before: number,
  of: Whose = "all",
): readonly StillRow[] {
  return sql
    .exec<StillRow>(
      "SELECT accountId, repoId, number, title, since, json_extract(waits, '$.kind') AS kind, " +
        "json_extract(waits, '$.accounts') AS accounts, coalesce(mergeable = 'conflicting', 0) AS inConflict, " +
        "coalesce(review = 'changes_requested', 0) AS sentBack FROM (" +
        "SELECT author_id AS accountId, repo_id AS repoId, number, title, waiting_since AS since, updated_at, " +
        "json_extract(pull, '$.waitingOn') AS waits, json_extract(pull, '$.draft') AS draft, " +
        "json_extract(pull, '$.mergeable') AS mergeable, json_extract(pull, '$.reviewState') AS review, " +
        HANDED_OVER_IN_CONFLICT +
        "AS conflicts " +
        OPEN_OF[of] +
        "AND waiting_since <= ? AND waiting_since > ? " +
        "ORDER BY waiting_since DESC LIMIT ?) AS v " +
        "WHERE accountId >= ? AND updated_at <= ? AND draft = 0 " +
        "AND coalesce(json_extract(waits, '$.teams'), 0) = 0 " +
        "AND NOT EXISTS (SELECT 1 FROM json_each(waits, '$.accounts') WHERE value = ?) " +
        "AND NOT (json_extract(waits, '$.kind') = 'merger' AND json_array_length(waits, '$.accounts') > 0) " +
        "AND conflicts = 0 " +
        "AND json_extract(waits, '$.kind') <> 'nobody' " +
        "AND NOT EXISTS (SELECT 1 FROM review_queue AS q WHERE q.repo_id = v.repoId AND q.number = v.number) " +
        "ORDER BY since DESC",
      owner,
      REQUESTED,
      ...(of === "head" ? [owner] : []),
      before,
      after,
      TO_MERGE_LOOK,
      AGENT_IDS,
      before,
      owner,
    )
    .toArray();
}

/** Whom an entry's author answers to, while it's an open pull request: undefined for any other, null where it isn't known. */
function selectOpenHead(
  sql: SqlStorage,
  repoId: number,
  number: number,
): { readonly authorId: number; readonly head: number | null } | undefined {
  return sql
    .exec<{ readonly authorId: number; readonly head: number | null }>(
      "SELECT author_id AS authorId, author_head AS head FROM reviews " +
        "WHERE repo_id = ? AND number = ? AND kind = 'pull' AND state = 'open'",
      repoId,
      number,
    )
    .toArray()[0];
}

function setHead(
  sql: SqlStorage,
  repoId: number,
  number: number,
  head: number,
): void {
  sql
    .exec(
      "UPDATE reviews SET author_head = ? WHERE repo_id = ? AND number = ? RETURNING number",
      head,
      repoId,
      number,
    )
    .toArray();
}

/**
 * `authorId`'s open pull requests answer to `head` from now on: whom those that answered to somebody else did. An author has few
 * open at once.
 */
function moveHead(
  sql: SqlStorage,
  authorId: number,
  head: number,
): ReadonlySet<number | null> {
  const open =
    "WHERE author_id = ? AND kind = 'pull' AND state = 'open' AND author_head IS NOT ?";
  const before = sql
    .exec<{ readonly head: number | null }>(
      "SELECT author_head AS head FROM reviews INDEXED BY reviews_author_open " +
        open,
      authorId,
      head,
    )
    .toArray();
  if (before.length > 0)
    sql
      .exec(
        "UPDATE reviews INDEXED BY reviews_author_open SET author_head = ? " +
          open +
          " RETURNING number",
        head,
        authorId,
        head,
      )
      .toArray();
  return new Set(before.map((r) => r.head));
}

/** The agents' open pull requests, for filling in whom each answers to. */
function openByAgents(sql: SqlStorage): readonly {
  readonly repoId: number;
  readonly number: number;
  readonly authorId: number;
}[] {
  return sql
    .exec<{ repoId: number; number: number; authorId: number }>(
      "SELECT repo_id AS repoId, number, author_id AS authorId FROM reviews INDEXED BY reviews_waiting " +
        "WHERE kind = 'pull' AND state = 'open' AND author_id >= ?",
      AGENT_IDS,
    )
    .toArray();
}

/** Each of them once: told apart here, since DISTINCT would sort them in SQL. */
const distinct = (
  rows: readonly { readonly head: number }[],
): ReadonlySet<number> => new Set(rows.map((r) => r.head));

/** The people whose agents have a pull request open in a repository. */
const headsIn = (sql: SqlStorage, repoId: number): ReadonlySet<number> =>
  distinct(
    sql
      .exec<{ readonly head: number }>(
        "SELECT author_head AS head FROM reviews INDEXED BY reviews_repo_updated " +
          "WHERE repo_id = ? AND kind = 'pull' AND state = 'open' AND author_head IS NOT NULL",
        repoId,
      )
      .toArray(),
  );

/** The most open pull requests of one agent's looked at for whom they answer to, and of those it was asked about. */
const RESTS_LOOK = 20;

/** The people told of a change that `agentId` opened, or was asked about or wrote on: whether it's at work decides whether theirs waits. */
const headsRestingOn = (
  sql: SqlStorage,
  agentId: number,
): ReadonlySet<number> =>
  distinct(
    sql
      .exec<{ readonly head: number }>(
        "SELECT head FROM (SELECT * FROM (SELECT author_head AS head FROM reviews INDEXED BY reviews_author_open " +
          "WHERE author_id = ?1 AND kind = 'pull' AND state = 'open' ORDER BY updated_at DESC LIMIT ?2) " +
          "UNION ALL SELECT * FROM (SELECT r.author_head AS head FROM review_people AS p INDEXED BY review_people_waiting " +
          "CROSS JOIN reviews AS r ON r.repo_id = p.repo_id AND r.number = p.number " +
          "WHERE p.account_id = ?1 AND p.waiting_since IS NOT NULL ORDER BY p.waiting_since DESC LIMIT ?2)) " +
          "WHERE head IS NOT NULL",
        agentId,
        RESTS_LOOK,
      )
      .toArray(),
  );

/** When the next of `head`'s began waiting after `after`; null: none did. */
const nextWaiting = (
  sql: SqlStorage,
  head: number,
  after: number,
): number | null =>
  sql
    .exec<{ readonly since: number | null }>(
      "SELECT MIN(waiting_since) AS since FROM reviews INDEXED BY reviews_head_waiting " +
        "WHERE author_head = ? AND kind = 'pull' AND state = 'open' AND waiting_since > ?",
      head,
      after,
    )
    .one().since;

/**
 * Of those of `head`'s that began waiting by `before`, when the first that something happened on after `before` last had
 * that happen; null: nothing did. Of as many as selectStill looks at.
 */
const nextQuiet = (
  sql: SqlStorage,
  head: number,
  after: number,
  before: number,
): number | null =>
  sql
    .exec<{ readonly at: number | null }>(
      "SELECT MIN(updated_at) AS at FROM (SELECT updated_at " +
        OPEN_OF.head +
        "AND waiting_since <= ? AND waiting_since > ? ORDER BY waiting_since DESC LIMIT ?) WHERE updated_at > ?",
      head,
      before,
      after,
      TO_MERGE_LOOK,
      before,
    )
    .one().at;

/** Whether any closed or merged entry is held. */
function anyClosed(sql: SqlStorage): boolean {
  return (
    sql
      .exec("SELECT 1 FROM reviews WHERE state IN ('closed', 'merged') LIMIT 1")
      .toArray().length > 0
  );
}

export type {
  Whose,
  PruneWalk,
  ReviewFilters,
  ReviewKeyset,
  ReviewOrder,
  ReviewPage,
  ReviewRow,
  ReviewUpdated,
  ReviewWalked,
};
export {
  moveHead,
  addedPeople,
  keptPeople,
  putBlocks,
  putLabel,
  putMilestone,
  hasMilestone,
  reviewsMigrations as migrations,
  anyClosed,
  newestOpenedBy,
  newestUnasked,
  headsIn,
  headsRestingOn,
  nextQuiet,
  nextWaiting,
  openByAgents,
  selectOpenHead,
  selectStill,
  selectToMerge,
  setHead,
  matchOf,
  pruneClosed,
  pullsOnly,
  reviewsCount,
  namedKeys,
  walkEnd,
  walkOf,
  WALK,
  reviewsPage,
  reviewsByKeys,
  personUpdated,
  walkReadable,
  keysetIn,
  matching,
  upsertReview,
  removeReview,
  removeRepoReviews,
  reposOf,
  mergeWords,
};
