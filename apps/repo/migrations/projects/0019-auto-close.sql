-- A fifth workflow, GitHub's "Auto-close issue": an issue's Status set to `option_id` closes it
-- (projects.ts WORKFLOWS, issue_auto_close). The table is made again for its CHECK, which named four
-- kinds, and every row is carried across. No row is written for the new kind, so it stays off in a
-- Project until an admin turns it on.
CREATE TABLE workflows_next (
  kind TEXT PRIMARY KEY CHECK (kind IN ('item_added', 'item_reopened', 'item_closed', 'pull_request_merged', 'issue_auto_close')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  option_id TEXT,
  updated_at INTEGER NOT NULL
);
INSERT INTO workflows_next (kind, enabled, option_id, updated_at)
  SELECT kind, enabled, option_id, updated_at FROM workflows;
DROP TABLE workflows;
ALTER TABLE workflows_next RENAME TO workflows;
