-- codespace, version 8: how many times in a row its machine stopped with nobody asking, so that it's started again
-- by itself once and not for ever (crash-ops.ts).
ALTER TABLE codespace ADD COLUMN crashes INTEGER NOT NULL DEFAULT 0;
