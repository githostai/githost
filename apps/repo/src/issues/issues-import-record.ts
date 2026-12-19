// What the record kept of the issues that were files: rows nothing writes any more, read only to
// carry on an issue's import (issues-import.ts). They go with it.
import type { SqlStorage, SqlStorageValue } from "@cloudflare/workers-types";
import { MAX_NAMED } from "@githost/lib/mentions";
import type * as Record_ from "../record/record.ts";

/** The changes kept of one file, at most. */
const HISTORY_KEEP = 50;

/** Their front matter's keys and closing value: the ones every file was written with. */
const KEYS = {
  state: { key: "state", closed: "done" },
  parent: "parent",
} as const;

/** One change to a file, by the commit that made it. */
interface HistoryEntry {
  readonly sha: string;
  readonly at: number;
  readonly author: Record_.Who;
  readonly changed: Readonly<
    Record<
      string,
      {
        readonly old: string | readonly string[] | null;
        readonly new: string | readonly string[] | null;
      }
    >
  >;
  readonly body: boolean;
  readonly comments: readonly string[];
  readonly created: boolean;
}

type FileRow = {
  readonly path: string;
  readonly project: string;
  readonly kind: string;
  readonly issue: string | null;
  readonly title: string;
  readonly front: string;
  readonly state: string | null;
  readonly body: string;
  readonly body_truncated: number;
  readonly branch: string | null;
  readonly diverged: number;
  readonly oid: string | null;
  readonly added_sha: string | null;
  readonly added_at: number | null;
  readonly added_by: string | null;
  readonly changed_sha: string | null;
  readonly changed_at: number | null;
  readonly changed_by: string | null;
  readonly built_from: string;
  /** An issue's parent in use; else null. */
  readonly parent: string | null;
  /** Its parent key's value as written: what a parent in neither place is shown as. */
  readonly parent_written: string | null;
  /** A value that resolves two ways: the link from the file and the path from the top; else null. */
  readonly parent_rel: string | null;
  readonly parent_top: string | null;
  /** The values its last indexed change touched (JSON; "#title", "#body"), or null: none to compare. */
  readonly changed_keys: string | null;
};

type ListedRow = FileRow & {
  readonly number: number | null;
  readonly comment_id: number | null;
  readonly comment_reach: string | null;
};

type HistoryRow = {
  readonly sha: string;
  readonly at: number;
  readonly author: string;
  readonly changed: string;
  readonly body: number;
  readonly comments: string;
  readonly created: number;
};

const FILE_COLUMNS =
  "path, project, kind, issue, title, front, state, body, body_truncated, branch, diverged, oid, " +
  "added_sha, added_at, added_by, changed_sha, changed_at, changed_by, built_from, parent, " +
  "parent_written, parent_rel, parent_top, changed_keys";

const LISTED =
  "SELECT " +
  FILE_COLUMNS.split(", ")
    .map((c) => "f." + c)
    .join(", ") +
  ", n.number AS number, c.id AS comment_id, c.reach AS comment_reach FROM record_files f " +
  "LEFT JOIN issue_numbers n ON n.kind = 'file' AND n.path = f.path " +
  "LEFT JOIN record_comment_ids c ON c.path = f.path";

function selectListed(sql: SqlStorage, path: string): ListedRow | undefined {
  return sql
    .exec<ListedRow & Record<string, SqlStorageValue>>(
      LISTED + " WHERE f.path = ?",
      path,
    )
    .toArray()[0];
}

/** A file's comments, oldest first (then by path), at most `limit` from `offset`. */
function selectComments(
  sql: SqlStorage,
  issue: string,
  limit: number,
  offset = 0,
): ListedRow[] {
  return sql
    .exec<ListedRow & Record<string, SqlStorageValue>>(
      LISTED +
        " WHERE f.issue = ? AND f.kind = 'comment' ORDER BY f.added_at NULLS LAST, f.path LIMIT ? OFFSET ?",
      issue,
      limit,
      offset,
    )
    .toArray();
}

/** A file's changes, oldest first, the newest HISTORY_KEEP. */
function selectHistory(sql: SqlStorage, subject: string): HistoryEntry[] {
  return sql
    .exec<HistoryRow & Record<string, SqlStorageValue>>(
      "SELECT sha, at, author, changed, body, comments, created FROM record_history WHERE subject = ? ORDER BY seq DESC LIMIT ?",
      subject,
      HISTORY_KEEP,
    )
    .toArray()
    .reverse()
    .map((r) => ({
      sha: r.sha,
      at: r.at,
      author: JSON.parse(r.author) as Record_.Who,
      changed: JSON.parse(r.changed) as HistoryEntry["changed"],
      body: r.body !== 0,
      comments: JSON.parse(r.comments) as string[],
      created: r.created !== 0,
    }));
}

/** A front matter's assignees: a list or a string of names, `@` optional. */
function assigneesOf(front: Record_.Front | undefined): string[] {
  const v = front?.["assignees"] ?? front?.["assignee"];
  const list = v === undefined ? [] : typeof v === "string" ? v.split(",") : v;
  return [
    ...new Set(
      list
        .map((n) => n.trim().replace(/^@/, "").toLowerCase())
        .filter((n) => n !== ""),
    ),
  ].slice(0, MAX_NAMED);
}

function frontOf(json: string): Record_.Front {
  return JSON.parse(json) as Record_.Front;
}

export type { FileRow, HistoryEntry, ListedRow };
export {
  KEYS,
  assigneesOf,
  frontOf,
  selectComments,
  selectHistory,
  selectListed,
};
