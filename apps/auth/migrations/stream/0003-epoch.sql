-- Which run of the stream this is: the home takes a higher one from its first event, and refuses a
-- lower. It goes up, to a time in ms, when this object's storage went back to a moment before
-- (start-over-ops.ts), since what it numbers next was numbered already. 0: it never has.
ALTER TABLE StreamCursor ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0;
