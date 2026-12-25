-- When each name's value was last saved, and by whom (githost#1072): after a leak, that tells a copy that leaked from the
-- one that replaced it. Null where the repository hasn't told it.
ALTER TABLE names_kept ADD COLUMN at INTEGER;
ALTER TABLE names_kept ADD COLUMN by_id INTEGER;
