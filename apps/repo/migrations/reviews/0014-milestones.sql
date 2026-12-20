-- milestone: and no:milestone in a search. An entry keeps its milestone's number, and the repository's
-- milestones are named here as repo/milestone says them, so renaming or deleting one is one row,
-- however many entries have it. A deleted one stays, hidden, as the Repo keeps it: its entries have none
-- until it's restored.
ALTER TABLE reviews ADD COLUMN milestone INTEGER;

CREATE TABLE repo_milestones (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  title_lc TEXT NOT NULL,
  deleted INTEGER NOT NULL,
  PRIMARY KEY (repo_id, number)
) WITHOUT ROWID;

-- A title nobody's live milestone has answers at once, from here, rather than walking every entry.
CREATE INDEX repo_milestones_title ON repo_milestones (title_lc, repo_id) WHERE deleted = 0;
