-- Whether the stop its queue is still to be asked is githost's, as its person's access ended and its work is kept, and
-- not one somebody pressed: what it holds goes on once access is back.
ALTER TABLE CodespaceAsk ADD COLUMN kept INTEGER NOT NULL DEFAULT 0 CHECK (kept IN (0, 1));
