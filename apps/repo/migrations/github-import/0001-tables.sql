-- The one copy of a GitHub repository's issues made here (githost#605): from where, who began it, and how
-- far it has come. One row, kept once it's done: it says when the copy was made and what didn't come.
CREATE TABLE github_import (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- This go of it: a step queued for an earlier one finds another here, and does nothing.
  run TEXT NOT NULL,
  -- `owner/name` on github.com, as GitHub writes it.
  repository TEXT NOT NULL,
  -- Who began it, or last had it go on, as they stood then (acts): each step asks whether they still may.
  act INTEGER NOT NULL,
  -- Whose repository it was. Another owner's import stops.
  owner_id INTEGER NOT NULL,
  -- Their GitHub token, sealed for this repository and this run (webhooks-seal.ts), and only while it runs.
  token TEXT,
  state TEXT NOT NULL CHECK (state IN ('running', 'stopped', 'done')),
  -- The list being read, and its next page's address: null, its first.
  list TEXT NOT NULL,
  next TEXT,
  -- When GitHub said to ask again; null while nothing is waited for.
  wait_until INTEGER,
  -- Pages in a row that GitHub's own trouble gave nothing for.
  failed INTEGER NOT NULL DEFAULT 0,
  -- Why it stopped (github-import.ts Stopped).
  stopped TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  -- JSON, by kind: how many came, and how many didn't.
  came TEXT NOT NULL DEFAULT '{}',
  missed TEXT NOT NULL DEFAULT '{}'
);
