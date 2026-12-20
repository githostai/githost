-- The overlaps aspect (docs/contributing/pull-requests.md#overlaps): one row per open branch holding
-- the paths it changes against its base, read by the `overlaps` check run on pull requests (and,
-- by §5, by a push's response).
--
-- ref: the full ref, refs/heads/<branch>, or refs/pull/<n>/head for a pull request whose head isn't
-- a branch here (a fork's, a refs/for proposal's). pull: the open pull request with this head, if
-- any; its merge/compute writes the row against the pull request's base. Written only when what it
-- holds changed; deleted when its branch merges or is deleted: bounded by open branches (a cap of
-- live state). Derived: nothing here is exported. paths: sorted, newline-joined, at most CAP_PATHS
-- (overlaps.ts). wide: 'capped' past the cap, 'unrelated' when the head shares no history with its
-- base (paths then empty). listed: the pull requests its last check named, a JSON list, so a change
-- or a close re-checks exactly those. A check reads the others by ref, a page at a time.
CREATE TABLE overlap_branches (
  ref TEXT PRIMARY KEY,
  base_ref TEXT NOT NULL,
  head_oid TEXT NOT NULL,
  paths TEXT NOT NULL,
  wide TEXT,
  pull INTEGER,
  listed TEXT NOT NULL DEFAULT '[]',
  -- Pushes write their branch's row (docs/contributing/git.md): pushed_at is when its branch last moved, and
  -- the synchronous reads (a push's `remote:` line, commit_files, the overlaps tool, a hook's e.work)
  -- read the PAGE most recently pushed open branches through overlap_branches_pushed. The check run
  -- still pages through every row by ref.
  -- agent_id, owner_id: who last moved it, whom those reads name, and whose own other branches a push
  -- isn't told of.
  pushed_at INTEGER NOT NULL DEFAULT 0,
  agent_id INTEGER,
  owner_id INTEGER
) WITHOUT ROWID;

-- A pull request's row, by its number.
CREATE UNIQUE INDEX overlap_branches_pull ON overlap_branches (pull) WHERE pull IS NOT NULL;

CREATE INDEX overlap_branches_pushed ON overlap_branches (pushed_at DESC);

-- One row once the measure of what was open before rows were kept is queued (OverlapsOps.backfill, at
-- a wake), or the repository was made since: so it's queued once.
CREATE TABLE overlaps_backfill (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  at INTEGER NOT NULL
);
