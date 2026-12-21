-- The pushhooks aspect, version 13: hooks that call githost while they run (githost#562).

-- Each run that may call out, from before it starts until it ends. A call is let through only while its
-- run is here at the attempt the call names, so a run that ended, or a try given up for another, reaches
-- nothing. One row a run, never one a call. Bound: the runs going now, and those of the past day that
-- died before they ended, which later runs drop.
CREATE TABLE push_hook_calls (
  -- push_hook_runs.seq.
  run INTEGER PRIMARY KEY,
  -- When this try began (ms).
  at INTEGER NOT NULL,
  -- The try that's going: from 1.
  attempt INTEGER NOT NULL,
  hook TEXT NOT NULL,
  -- The act that landed the register.ts that runs: who answers for it.
  landing INTEGER NOT NULL,
  -- The act that set it off; null: a schedule did.
  cause INTEGER,
  -- What the first line of whatever it writes says: which mod, on what, and who answers for it.
  line TEXT NOT NULL,
  -- 1 once it asked for anything but a read: it may have changed something, so it's never tried again.
  wrote INTEGER NOT NULL DEFAULT 0
);

-- What each hook's calls have used of the API this hour. Counted by hook, so strangers who set off a
-- hook that listens to them use up only that one's. Bound: the hooks of a register.ts, and a few ended
-- hours each charge drops.
CREATE TABLE push_hook_rates (
  hook TEXT PRIMARY KEY,
  -- The hour's end, epoch seconds.
  reset INTEGER NOT NULL,
  core INTEGER NOT NULL,
  writes INTEGER NOT NULL,
  -- The minute's end, epoch seconds.
  minute_reset INTEGER NOT NULL,
  minute_writes INTEGER NOT NULL
) WITHOUT ROWID;
