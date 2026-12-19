-- issue_numbers keeps no path. It held an issue file's path while that file held the number, and an imported
-- issue's path so it was never numbered again. Issue files are gone, and every reader goes by number now. A number of
-- kind 'file' stays taken. issues.number references this table, so the check waits for the end of the migration's
-- transaction, and the sequence carries on from where it was, so no number is given twice.
PRAGMA defer_foreign_keys = ON;
CREATE TABLE issue_numbers_25 (
  number INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull', 'file')),
  at INTEGER NOT NULL
);
INSERT INTO issue_numbers_25 (number, kind, at) SELECT number, kind, at FROM issue_numbers;
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'issue_numbers_25', seq FROM sqlite_sequence WHERE name = 'issue_numbers'
  AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'issue_numbers_25');
UPDATE sqlite_sequence
  SET seq = max(seq, (SELECT seq FROM sqlite_sequence WHERE name = 'issue_numbers'))
  WHERE name = 'issue_numbers_25';
DROP TABLE issue_numbers;
ALTER TABLE issue_numbers_25 RENAME TO issue_numbers;
