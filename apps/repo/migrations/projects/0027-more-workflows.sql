-- GitHub's other four built-in workflows (#504, #505, #506): "Code review approved", "Code changes
-- requested" and "Pull request linked to issue", which set Status as the others do, and "Auto-add
-- sub-issues to project", which adds an item's new sub-issues as the person who turned it on
-- (`by_*`, set whenever someone changes a workflow; null for one nobody has). SQLite can't change a
-- CHECK in place, so the table is made again with every row it had.
CREATE TABLE kept_workflows AS
  SELECT kind, enabled, option_id, updated_at FROM workflows;

DROP TABLE workflows;

CREATE TABLE workflows (
  kind TEXT PRIMARY KEY CHECK (kind IN ('item_added', 'item_reopened', 'item_closed', 'pull_request_merged', 'issue_auto_close', 'code_review_approved', 'code_changes_requested', 'pull_request_linked', 'sub_issues_added')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  option_id TEXT,
  updated_at INTEGER NOT NULL,
  by_id INTEGER,
  by_login TEXT,
  by_type TEXT,
  CHECK ((by_id IS NULL) = (by_login IS NULL) AND (by_id IS NULL) = (by_type IS NULL))
);

INSERT INTO workflows (kind, enabled, option_id, updated_at)
  SELECT kind, enabled, option_id, updated_at FROM kept_workflows;

DROP TABLE kept_workflows;
