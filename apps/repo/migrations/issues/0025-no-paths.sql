-- issue_numbers keeps no path. It held an issue file's path while that file held the number, and an imported
-- issue's path so it was never numbered again. Issue files are gone, and every reader goes by number now. A number of
-- kind 'file' stays taken.
--
-- issues.number references this table, so it's made again under its own name: dropping it leaves those references
-- unmet until the end of the migration's transaction, and putting each number back meets them. The sequence carries on
-- from where it was, so no number is given twice.
PRAGMA defer_foreign_keys = ON;
CREATE TABLE issue_numbers_kept AS SELECT number, kind, at FROM issue_numbers;
CREATE TABLE issue_numbers_seq AS SELECT seq FROM sqlite_sequence WHERE name = 'issue_numbers';
DROP TABLE issue_numbers;
CREATE TABLE issue_numbers (
  number INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('issue', 'pull', 'file')),
  at INTEGER NOT NULL
);
INSERT INTO issue_numbers (number, kind, at) SELECT number, kind, at FROM issue_numbers_kept;
UPDATE sqlite_sequence SET seq = max(seq, (SELECT seq FROM issue_numbers_seq)) WHERE name = 'issue_numbers';
INSERT INTO sqlite_sequence (name, seq)
  SELECT 'issue_numbers', seq FROM issue_numbers_seq
  WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'issue_numbers');
DROP TABLE issue_numbers_kept;
DROP TABLE issue_numbers_seq;
