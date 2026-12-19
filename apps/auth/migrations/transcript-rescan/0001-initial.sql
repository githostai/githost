-- A rescan of the agent's stored transcripts for githost credentials (src/transcript/
-- transcript-rescan-ops.ts): one row while it runs, and after, with what it found. Started by a site
-- administrator through api; each transcript/rescan message scans one part and moves the cursor on.
CREATE TABLE TranscriptRescan (
  accountId INTEGER PRIMARY KEY,
  -- The cursor: the next byte to scan is `at` of `session`; '' before the first session.
  session TEXT NOT NULL,
  at INTEGER NOT NULL,
  -- Up to LEAK_TAIL bytes stored just before `at`, as stored after this rescan's redaction, so a
  -- credential split across two parts is still found; empty at a session's start or after a gap.
  tail BLOB NOT NULL,
  startedAt INTEGER NOT NULL,
  -- When the last session was scanned; null while it runs.
  doneAt INTEGER,
  -- Credentials of the agent's chain redacted, and credentials ended (or queued to be).
  redacted INTEGER NOT NULL DEFAULT 0,
  ended INTEGER NOT NULL DEFAULT 0
);
