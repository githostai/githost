-- What this repository last told its forks of itself or its organization being deleted, restored or purged.
CREATE TABLE fork_tellings (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  -- The telling's number, above every one before it: a fork that heard a later one ignores it.
  seq INTEGER NOT NULL,
  -- When its organization was last deleted or restored, by auth's clock, as its Tenant said: 0 for never.
  org_at INTEGER NOT NULL DEFAULT 0,
  -- Who deleted its organization, while it's deleted.
  org_by INTEGER
);
