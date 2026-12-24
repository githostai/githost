-- Whether its machine took what it's to keep (`keep`, cleared as it's handed) and is still up: 1. 2: githost brought it up
-- for that alone, before deleting a codespace nobody uses (githost#925), so its minutes aren't its person's. 0: neither.
-- No limit of the month's stops one meanwhile.
ALTER TABLE codespace ADD COLUMN keeping INTEGER NOT NULL DEFAULT 0;
-- When the last such machine started, ms, once it ended: its end told again charges nothing either. Null: none has.
ALTER TABLE codespace ADD COLUMN uncharged INTEGER;
