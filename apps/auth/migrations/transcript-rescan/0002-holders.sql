-- Whose credentials, and of what kind, a rescan found outside the agent's chain (src/transcript/
-- transcript-rescan-ops.ts): those it ended, and those it found already written over with `*`, whose
-- kind letter and account the stored bytes keep. One row per holder and kind; a rescan started again
-- clears them.
CREATE TABLE TranscriptRescanHolder (
  accountId INTEGER,
  holder INTEGER,
  kind TEXT,
  PRIMARY KEY (accountId, holder, kind)
) WITHOUT ROWID;
-- Pairs a step found past the most it records (HOLDERS_PAGE), so a reader knows the list is short.
ALTER TABLE TranscriptRescan ADD COLUMN holdersPast INTEGER NOT NULL DEFAULT 0;
-- 1 while the last rescan's holders are still being let go, a page a step, before this one records any.
ALTER TABLE TranscriptRescan ADD COLUMN holdersClear INTEGER NOT NULL DEFAULT 0;
