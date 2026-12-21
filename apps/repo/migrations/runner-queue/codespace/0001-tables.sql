-- RunnerQueue aspect "codespace" v1 (src/runner-queue/codespace/): what a person's own codespace has beside
-- its runner row. One row, and none for any other kind of runner.
CREATE TABLE codespace (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  -- Idle this long, it sleeps: its person's setting, sent with each boot.
  idle_minutes INTEGER NOT NULL CHECK (idle_minutes > 0),
  -- Since when its person wants it up though no job waits: from their start until its githostd asks for
  -- work, or it's stopped or can't start. Null: nobody waits for it.
  wanted_at INTEGER,
  -- Whether Claude Code is signed in there, as githostd last said; null: it hasn't.
  signed_in INTEGER CHECK (signed_in IN (0, 1))
);
