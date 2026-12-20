-- The ingest aspect: how far each stream delivering here has been applied. A batch is applied in
-- order and once: events at or before acked_seq are acked again, and a gap is answered resendFrom.
CREATE TABLE streams (
  kind TEXT NOT NULL CHECK (kind IN ('repo', 'account')),
  id INTEGER NOT NULL,
  acked_seq INTEGER NOT NULL,
  -- A repository's stream restarts at seq 1 when a transfer brings it here (or back here): the
  -- sender's epoch is the repository's transfer generation, and a newer one resets this row. An older
  -- epoch is a stream that has moved on, answered 410 so its sender drops it.
  epoch INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, id)
);

-- Events ingest couldn't apply (a contract bug between versions): acked past and never retried, so
-- they're kept here to be looked at, at most 4 KB of each, and pruned with the feed's window.
CREATE TABLE rejected (
  stream_kind TEXT NOT NULL,
  stream_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  PRIMARY KEY (stream_kind, stream_id, seq)
);

CREATE INDEX rejected_at ON rejected (at);

-- The newest seq of each state event a stream applied here (a name, a visibility, a chain, a cap), so
-- a refused one replayed late can't set what a newer one already replaced (ingest-ops.ts replay).
CREATE TABLE latest (
  stream_kind TEXT NOT NULL,
  stream_id INTEGER NOT NULL,
  type TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (stream_kind, stream_id, type)
) WITHOUT ROWID;
