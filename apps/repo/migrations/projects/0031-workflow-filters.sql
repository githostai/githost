-- A Project's workflows by number, not kind (GitHub's Duplicate workflow): the nine built-ins keep
-- their numbers 1 to 9 and names, and a duplicate takes the next number, with a name of its own;
-- AUTOINCREMENT keeps the highest ever given in sqlite_sequence, so a deleted duplicate's number, which
-- a page's form or a link may still name, is never given again. Each
-- may have a filter, in a view's filter language; null runs for every item, as each did before.
-- Each row kept so far is one of the nine, changed by someone: it keeps its kind's number and name.
CREATE TABLE kept_workflows AS
  SELECT kind, enabled, option_id, updated_at, by_id, by_login, by_type FROM workflows;

DROP TABLE workflows;

CREATE TABLE workflows (
  number INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('item_added', 'item_reopened', 'item_closed', 'pull_request_merged', 'issue_auto_close', 'code_review_approved', 'code_changes_requested', 'pull_request_linked', 'sub_issues_added')),
  name TEXT NOT NULL,
  filter TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  option_id TEXT,
  updated_at INTEGER NOT NULL,
  by_id INTEGER,
  by_login TEXT,
  by_type TEXT,
  CHECK ((by_id IS NULL) = (by_login IS NULL) AND (by_id IS NULL) = (by_type IS NULL))
);

INSERT INTO workflows (number, kind, name, filter, enabled, option_id, updated_at, by_id, by_login, by_type)
  SELECT
    CASE kind
      WHEN 'item_added' THEN 1
      WHEN 'item_reopened' THEN 2
      WHEN 'item_closed' THEN 3
      WHEN 'pull_request_merged' THEN 4
      WHEN 'issue_auto_close' THEN 5
      WHEN 'code_review_approved' THEN 6
      WHEN 'code_changes_requested' THEN 7
      WHEN 'pull_request_linked' THEN 8
      WHEN 'sub_issues_added' THEN 9
    END,
    kind,
    CASE kind
      WHEN 'item_added' THEN 'Item added to project'
      WHEN 'item_reopened' THEN 'Item reopened'
      WHEN 'item_closed' THEN 'Item closed'
      WHEN 'pull_request_merged' THEN 'Pull request merged'
      WHEN 'issue_auto_close' THEN 'Auto-close issue'
      WHEN 'code_review_approved' THEN 'Code review approved'
      WHEN 'code_changes_requested' THEN 'Code changes requested'
      WHEN 'pull_request_linked' THEN 'Pull request linked to issue'
      WHEN 'sub_issues_added' THEN 'Auto-add sub-issues to project'
    END,
    NULL, enabled, option_id, updated_at, by_id, by_login, by_type
  FROM kept_workflows;

DROP TABLE kept_workflows;
