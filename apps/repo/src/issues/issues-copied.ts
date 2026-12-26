// Issues, comments, labels and milestones written as they were on GitHub (github-import): their numbers,
// times and authors there. Nothing here records an event, a mention or a subscription, so nobody is told,
// no agent wakes, and no workflow, webhook or mod hears of it; the owner's lists and search are told at the
// end, all at once and silently (ReplicationOps.retell). In the caller's transaction, a page at a time.
//
// Each write does nothing the second time, by the number or GitHub's id, so a page read twice comes once.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as GithubRead from "../github-import/github-read.ts";
import type * as Repo from "../repo/repo.ts";
import * as Issues from "./issues.ts";
import { storedOutside } from "./outside.ts";

/** Whom GitHub credits the words of an account that's gone to. They're still words from there (tellable). */
const GHOST: GithubRead.Person = { id: 10_137, login: "ghost" };

const outside = (p: GithubRead.Person | null): string | null =>
  p === null
    ? null
    : storedOutside({
        outside: { host: "github.com", id: p.id, login: p.login },
      });

const reasonOf = (reason: string | null): Issues.StateReason | null =>
  reason === "completed" || reason === "not_planned" || reason === "duplicate"
    ? reason
    : null;

const lockReasonOf = (reason: string | null): Issues.LockReason | null =>
  reason === "off-topic" ||
  reason === "too heated" ||
  reason === "resolved" ||
  reason === "spam"
    ? reason
    : null;

/** Whether anything here has a number, or there's a milestone: a copy would have to renumber. */
const hasNumbers = (sql: SqlStorage): boolean =>
  sql
    .exec(
      "SELECT 1 FROM (SELECT number FROM issue_numbers UNION ALL SELECT number FROM milestones) LIMIT 1",
    )
    .toArray().length > 0;

/** Whatever is opened here from now on is numbered after `number`, which stays its own on GitHub. */
function reserveThrough(
  sql: SqlStorage,
  number: number,
  isPull: boolean,
  now: number,
): void {
  sql.exec(
    "INSERT OR IGNORE INTO issue_numbers (number, kind, at) VALUES (?, ?, ?)",
    number,
    isPull ? "pull" : "issue",
    now,
  );
}

/** A label by its name, which GitHub matches without regard to case, as githost does. */
function putLabel(
  sql: SqlStorage,
  label: GithubRead.Label,
  now: Repo.Millis,
): void {
  sql.exec(
    "INSERT INTO labels (name, color, description, created_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (name) WHERE deleted_at IS NULL DO UPDATE SET name = excluded.name, " +
      "color = excluded.color, description = excluded.description",
    label.name,
    label.color,
    label.description,
    now,
  );
}

/** → whether it's here now, as this copy's. Its title may be another's that was made here meanwhile. */
function putMilestone(sql: SqlStorage, m: GithubRead.Milestone): boolean {
  return (
    sql
      .exec(
        "INSERT OR IGNORE INTO milestones (number, title, description, state, due_on, creator_id, creator_outside, " +
          "created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING number",
        m.number,
        m.title,
        m.description,
        m.state,
        m.dueOn,
        Issues.NOBODY,
        outside(m.creator ?? GHOST),
        m.createdAt,
        m.updatedAt,
        m.closedAt,
      )
      .toArray().length > 0
  );
}

/** Its labels, by name; one GitHub has deleted since the labels were read is made as the issue has it. */
function putIssueLabels(
  sql: SqlStorage,
  issue: GithubRead.Issue,
  known: Map<string, number>,
  now: Repo.Millis,
): void {
  const ids = issue.labels.slice(0, Issues.MAX_LABELS).map((label) => {
    const name = label.name.toLowerCase();
    const had = known.get(name);
    if (had !== undefined) return had;
    putLabel(sql, label, now);
    const { id } = sql
      .exec<{ id: number }>(
        "SELECT label_id AS id FROM labels WHERE name = ? AND deleted_at IS NULL",
        label.name,
      )
      .one();
    known.set(name, id);
    return id;
  });
  if (ids.length > 0)
    sql.exec(
      "INSERT OR IGNORE INTO issue_labels (number, label_id) SELECT ?, value FROM json_each(?)",
      issue.number,
      JSON.stringify(ids),
    );
}

/** How a page went: written now, there already from this copy, or its number taken by something made here. */
type Put = "came" | "had" | "taken";

/** Whose a number is: free, this copy's (an author on GitHub, or kept for it), or something made here. */
function holderOf(sql: SqlStorage, number: number): "free" | "copy" | "here" {
  const row = sql
    .exec<{ copied: number; hidden: number }>(
      "SELECT (act IS NULL AND author_id = 0) AS copied, 0 AS hidden FROM issues WHERE number = ?1 " +
        "UNION ALL SELECT 0, 1 FROM issues_hidden WHERE number = ?1 LIMIT 1",
      number,
    )
    .toArray()[0];
  if (row === undefined) return "free";
  // One deleted here since stays deleted: this copy brought it, and somebody took it away.
  return row.copied === 1 || row.hidden === 1 ? "copy" : "here";
}

/** An issue, or a pull request's issue part, with its labels, and the closing its timeline shows. */
function putIssue(
  sql: SqlStorage,
  issue: GithubRead.Issue,
  known: Map<string, number>,
  now: Repo.Millis,
  /** What only a pull request has: when it merged and as which commit, null where it didn't. */
  pull?: { readonly merged: { at: Repo.Millis; oid: Repo.Oid } | null },
): Put {
  const holder = holderOf(sql, issue.number);
  if (holder !== "free") return holder === "copy" ? "had" : "taken";
  reserveThrough(sql, issue.number, pull !== undefined, issue.createdAt);
  const merged = pull?.merged ?? null;
  const closed = issue.state === "closed";
  const reason = closed ? reasonOf(issue.stateReason) : null;
  sql.exec(
    "INSERT INTO issues (number, is_pull, title, body, author_id, author_outside, author_relation, state, state_reason, " +
      "locked, lock_reason, milestone, created_at, updated_at, closed_at, closed_by_id, closed_by_outside, merged_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'none', ?, ?, ?, ?, (SELECT number FROM milestones WHERE number = ?), ?, ?, ?, ?, ?, ?)",
    issue.number,
    pull === undefined ? 0 : 1,
    issue.title,
    issue.body,
    Issues.NOBODY,
    outside(issue.author ?? GHOST),
    issue.state,
    reason,
    issue.locked ? 1 : 0,
    issue.locked ? lockReasonOf(issue.lockReason) : null,
    issue.milestone,
    issue.createdAt,
    issue.updatedAt,
    closed ? issue.closedAt : null,
    closed ? Issues.NOBODY : null,
    closed ? outside(issue.closedBy) : null,
    merged?.at ?? null,
  );
  putIssueLabels(sql, issue, known, now);
  const happened = (data: Issues.EventData, at: Repo.Millis): void => {
    sql.exec(
      "INSERT INTO issue_events (number, event, actor_id, actor_outside, at, data) VALUES (?, ?, ?, ?, ?, ?)",
      issue.number,
      data.event,
      Issues.NOBODY,
      outside(issue.closedBy),
      at,
      JSON.stringify(data),
    );
  };
  // Merged and then closed, as one merged here reads.
  if (merged !== null)
    happened({ event: "merged", commitOid: merged.oid }, merged.at);
  if (closed && issue.closedAt !== null)
    happened(
      { event: "closed", stateReason: reason, commitOid: null, pull: null },
      issue.closedAt,
    );
  return "came";
}

/** What `numbers` are of this copy: an issue, or a pull request's number, kept for it. Absent: neither. */
function kindsOf(
  sql: SqlStorage,
  numbers: readonly number[],
): Map<number, "issue" | "pull"> {
  return new Map(
    sql
      .exec<{ number: number; kind: string }>(
        "SELECT n.number, n.kind FROM issue_numbers n LEFT JOIN issues i ON i.number = n.number " +
          "WHERE n.number IN (SELECT value FROM json_each(?)) AND (n.kind = 'pull' OR (i.act IS NULL AND i.author_id = 0))",
        JSON.stringify(numbers),
      )
      .toArray()
      .map((r) => [r.number, r.kind === "pull" ? "pull" : "issue"]),
  );
}

/** Comments on issues that are here, and each issue's count of them. → how many came now. */
function putComments(
  sql: SqlStorage,
  comments: readonly GithubRead.Comment[],
): number {
  const added = new Map<number, number>();
  for (const c of comments) {
    const [row] = sql
      .exec(
        "INSERT INTO issue_comments (number, author_id, author_outside, author_relation, body, created_at, updated_at, edited_at, github_id) " +
          "VALUES (?1, ?2, ?3, 'none', ?4, ?5, ?6, ?6, ?7) ON CONFLICT (github_id) WHERE github_id IS NOT NULL DO NOTHING RETURNING comment_id",
        c.number,
        Issues.NOBODY,
        outside(c.author ?? GHOST),
        c.body,
        c.createdAt,
        c.updatedAt === c.createdAt ? null : c.updatedAt,
        c.id,
      )
      .toArray();
    if (row !== undefined) added.set(c.number, (added.get(c.number) ?? 0) + 1);
  }
  let came = 0;
  for (const [number, n] of added) {
    came += n;
    sql.exec(
      "UPDATE issues SET comments = comments + ? WHERE number = ?",
      n,
      number,
    );
  }
  return came;
}

export type { Put };
export {
  GHOST,
  hasNumbers,
  kindsOf,
  outside,
  putComments,
  putIssue,
  putLabel,
  putMilestone,
  reserveThrough,
};
