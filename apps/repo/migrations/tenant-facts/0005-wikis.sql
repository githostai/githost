-- The Tenant's public wikis' pages in its fact store (githost/githost#385). wiki_store holds a repository
-- while the store has its pages or is being given them: `after` is the last file sent by a walk of
-- them all, null when none is under way; `dropping`, that they're being deleted there instead,
-- because it's no longer public, its wiki is off or it left.
CREATE TABLE wiki_store (
  repo_id INTEGER PRIMARY KEY NOT NULL,
  after TEXT,
  dropping INTEGER NOT NULL DEFAULT 0 CHECK (dropping IN (0, 1))
) STRICT;

CREATE INDEX wiki_store_walks ON wiki_store (repo_id) WHERE after IS NOT NULL;

-- Their pages changed since they were last sent: each as it stands then, or gone. `version` counts
-- its changes, so a write clears only what it sent.
CREATE TABLE wiki_out (
  repo_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (repo_id, path)
) STRICT, WITHOUT ROWID;
