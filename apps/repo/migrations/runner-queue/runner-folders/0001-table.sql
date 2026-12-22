-- The folders agents have on a person's computer, as its githostd last said (lib's agent-folders.ts), as JSON, and who
-- added the computer: they're for that person alone (runner-queue-sql.ts selectFoldersFor). A table of its own, since
-- the runner's row is written as it's heard from and this can be large. No row: it never has said.
CREATE TABLE runner_folders (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  person_id INTEGER NOT NULL,
  folders TEXT NOT NULL CHECK (json_valid(folders))
) STRICT;
