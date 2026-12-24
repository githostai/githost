-- Where each key's and secret's name is saved in the repositories here, as each repository last told it (githost#1058): an
-- owner with a leaked key asks once for every place that saves its name. Names, never values. Told whole each time by the
-- repository (saved-names/tell), and gone with it when it's purged or moves away.
CREATE TABLE names_kept (
  repo_id INTEGER NOT NULL,
  -- 'key', 'actions', 'codespaces' or 'environment'.
  kind TEXT NOT NULL,
  -- A saved key's number, an environment's name, or ''.
  place TEXT NOT NULL,
  -- Capitals don't tell two names apart when somebody looks for one.
  name TEXT NOT NULL COLLATE NOCASE,
  PRIMARY KEY (repo_id, kind, place, name)
) STRICT, WITHOUT ROWID;

CREATE INDEX names_kept_by_name ON names_kept (name);

-- The repositories that have told, none of a name included. No row: it hasn't yet, which isn't the same as having none.
-- `whole` is 0 for one with more than it tells.
CREATE TABLE names_told (
  repo_id INTEGER PRIMARY KEY,
  whole INTEGER NOT NULL CHECK (whole IN (0, 1))
) STRICT;
