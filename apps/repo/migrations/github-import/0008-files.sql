-- The files of a copy's project that GitHub keeps in Git LFS (githost#1193). JSON (github-files.ts Kept): how far they
-- are, and what came of them. NULL: the project has none, or it was copied before they came.
ALTER TABLE github_import ADD COLUMN files TEXT;

-- Each that isn't here yet, in the order the engine named them. A row goes as its file comes.
CREATE TABLE github_files (
  n INTEGER PRIMARY KEY,
  oid TEXT NOT NULL UNIQUE,
  bytes INTEGER NOT NULL,
  -- 1: the default branch shows it as the code came. 0: only an older commit does, or another branch.
  today INTEGER NOT NULL,
  -- Where the default branch has it, for as many as the engine gave.
  path TEXT,
  -- How often it was begun: counted before it is, so one that its alarm ended with counts too.
  tries INTEGER NOT NULL DEFAULT 0,
  -- Why it stayed on GitHub (github-import.ts FilesLeft); NULL: still to come, or to be asked for.
  why TEXT
) STRICT;
CREATE INDEX github_files_next ON github_files (today DESC, tries, n) WHERE why IS NULL;
CREATE INDEX github_files_why ON github_files (why, n) WHERE why IS NOT NULL;
CREATE INDEX github_files_tried ON github_files (tries) WHERE tries > 0;
CREATE INDEX github_files_left ON github_files (n) WHERE why IS NOT NULL AND path IS NOT NULL;
