-- Whether whoever set the mirror up has been told that its pushes don't go (githost#1115), once for each time it stops.
--
-- `failing_since`: the first failed push since one went (null: the last one went, or none has been tried).
-- `told_at`: when they were told of it (null: not yet). A mirror already failing counts from its next push.
ALTER TABLE mirror ADD COLUMN failing_since INTEGER;
ALTER TABLE mirror ADD COLUMN told_at INTEGER;
