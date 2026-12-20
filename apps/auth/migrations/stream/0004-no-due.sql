-- The queue's own message says when the next delivery is due. `lastSeq` is written as events are
-- acked, with `acked`: the last seq given out is the larger of it and the newest event held, and only
-- acked events go, so no seq is given out twice.
ALTER TABLE StreamCursor DROP COLUMN dueAt;
