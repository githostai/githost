-- At a retired agent's object: what its own machine at githost couldn't save, a row for each repository and one for
-- the files in none (src/left/, githost#780). A row goes once it's been deleted, or its time is up.
CREATE TABLE LeftWork (
  -- What a page or a request names it by: a folder may be '.', which no URL can carry.
  id INTEGER PRIMARY KEY,
  -- The clone's folder in the agent's, or '/files' for the files in no repository.
  folder TEXT NOT NULL UNIQUE,
  runner TEXT NOT NULL,
  -- owner/name on githost; null where its remote wasn't here, and for the files in none.
  repository TEXT,
  why TEXT NOT NULL,
  -- The download: its object's name, its size, and the files in it. Null where the machine couldn't make one.
  name TEXT,
  bytes INTEGER,
  files INTEGER,
  -- How often the machine was asked without giving a download.
  tries INTEGER NOT NULL,
  -- Who could open it when its people were told, by account id, JSON; null until then.
  openTo TEXT,
  -- Its repository is in the account of the agent's own owner.
  ours INTEGER NOT NULL DEFAULT 0,
  -- The one person it's passed on to where nobody in openTo could; null for an organization's owners.
  passedTo INTEGER,
  -- The first of them, by login, for whoever can't open it.
  openToLogin TEXT,
  -- When it goes, ms: 30 days after somebody who can open it was told. Null: it waits.
  goesAt INTEGER,
  CHECK ((name IS NULL) = (bytes IS NULL) AND (name IS NULL) = (files IS NULL))
) STRICT;
