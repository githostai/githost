// The rows the record kept of an issue that was a file (issues-import-record.ts), as it wrote them.
import type { SqlStorage } from "@cloudflare/workers-types";
import type {
  FileRow,
  HistoryEntry,
} from "../../src/issues/issues-import-record.ts";

const FILE_COLUMNS =
  "path, project, kind, issue, title, front, state, body, body_truncated, branch, diverged, oid, " +
  "added_sha, added_at, added_by, changed_sha, changed_at, changed_by, built_from, parent, " +
  "parent_written, parent_rel, parent_top, changed_keys";

function putFile(sql: SqlStorage, f: FileRow): void {
  sql.exec(
    "INSERT OR REPLACE INTO record_files (" +
      FILE_COLUMNS +
      ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    f.path,
    f.project,
    f.kind,
    f.issue,
    f.title,
    f.front,
    f.state,
    f.body,
    f.body_truncated,
    f.branch,
    f.diverged,
    f.oid,
    f.added_sha,
    f.added_at,
    f.added_by,
    f.changed_sha,
    f.changed_at,
    f.changed_by,
    f.built_from,
    f.parent,
    f.parent_written,
    f.parent_rel,
    f.parent_top,
    f.changed_keys,
  );
}

function insertHistory(
  sql: SqlStorage,
  subject: string,
  e: HistoryEntry,
): void {
  sql.exec(
    "INSERT OR IGNORE INTO record_history (subject, sha, at, author, changed, body, comments, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    subject,
    e.sha,
    e.at,
    JSON.stringify(e.author),
    JSON.stringify(e.changed),
    e.body ? 1 : 0,
    JSON.stringify(e.comments),
    e.created ? 1 : 0,
  );
}

function commentId(sql: SqlStorage, path: string): void {
  sql.exec(
    "INSERT INTO record_comment_ids (id, path) SELECT COALESCE(MAX(id), 1500000000) + 1, ? FROM record_comment_ids",
    path,
  );
}

export { commentId, insertHistory, putFile };
