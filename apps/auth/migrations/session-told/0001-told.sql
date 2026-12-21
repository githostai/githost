-- A move is told its home off the request that made it (session/told). `untold`: this session moved
-- since its home was last told, set by the move's own UPDATE and cleared by the telling, which tells
-- each untold end once. The `told*` columns are the run its home was last told, written only when
-- it's told, so a move writes the session's row alone. Null `toldState`: nothing told yet, so the
-- next telling tells it as it stands. Nothing to fill: an object's first telling after this does that.
ALTER TABLE Session ADD COLUMN untold INTEGER NOT NULL DEFAULT 0;
ALTER TABLE SessionState ADD COLUMN toldState TEXT;
ALTER TABLE SessionState ADD COLUMN toldSince INTEGER;
ALTER TABLE SessionState ADD COLUMN toldSession TEXT;
ALTER TABLE SessionState ADD COLUMN toldCause TEXT;
ALTER TABLE SessionState ADD COLUMN toldLast TEXT;
ALTER TABLE SessionState ADD COLUMN toldComputer TEXT;
