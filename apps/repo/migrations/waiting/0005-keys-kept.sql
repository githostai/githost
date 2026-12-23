-- A key an agent asked for keeps its row until the ask is over, however long that takes (githost#873), so nothing
-- reads the rows by their age.
DROP INDEX key_asked_at;
