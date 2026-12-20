-- The newest withdrawal mark's time, kept after its cascade finishes and the mark is deleted. A row
-- given after a mark is stamped past it, and a mark after that row must take it: read from the live
-- marks alone, the newest's time went back when its cascade finished, and a mark made after a row given
-- in the same millisecond could miss it (timeAfterMarks). One row.
CREATE TABLE mark_clock (
  id INTEGER PRIMARY KEY CHECK (id = 0),
  last INTEGER NOT NULL
);

INSERT INTO mark_clock (id, last) SELECT 0, COALESCE(MAX(at), 0) FROM withdrawals;
