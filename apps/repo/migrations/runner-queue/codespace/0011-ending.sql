-- Whether its machine, asked to stop as it was locked, is still to end: until it has, a start waits for its next one.
ALTER TABLE codespace ADD COLUMN ending INTEGER NOT NULL DEFAULT 0 CHECK (ending IN (0, 1));
