-- codespace, version 9: how many times in a row its machine stopped with nobody asking, so that it's started again
-- by itself once and not for ever (codespace-ops.ts). Null: it isn't to be, since somebody stopped it, or it's up
-- only to hand its work over.
ALTER TABLE codespace ADD COLUMN crashes INTEGER DEFAULT 0;
