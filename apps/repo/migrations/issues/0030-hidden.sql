-- An issue a repository's admin deleted (githost#551). Its `issues` row moves here as JSON, so every
-- read of `issues` leaves it out and the count triggers take it off; restored within the window, it
-- moves back. Its comments, reactions, events and versions stay where they are, unread (each read of
-- them goes through the issue), until the purge: once purge_at passes (the repository's restore
-- window, or at once when a person asks), the issues sweep clears them in pages and leaves this row
-- with `row` NULL, so the number answers 410 for good and is never given again. Nothing on a new
-- repository, and nothing to fill on an old one.
--
-- A later issues migration that changes what a column means rewrites it here too, inside `row`
-- (json_set), for the issues hidden within the window: these rows are outside its UPDATE on issues.
CREATE TABLE issues_hidden (
  number INTEGER PRIMARY KEY REFERENCES issue_numbers (number),
  -- The issues row as it was, as json_object; NULL once purged.
  row TEXT,
  hidden_at INTEGER NOT NULL,
  hidden_by INTEGER NOT NULL,
  hidden_by_owner INTEGER,
  -- When the sweep purges it; NULL once purged.
  purge_at INTEGER,
  purged_at INTEGER
);

CREATE INDEX issues_hidden_purge ON issues_hidden (purge_at) WHERE purge_at IS NOT NULL;
