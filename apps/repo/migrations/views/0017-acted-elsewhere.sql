-- The other owners an agent homed here has acted in, and when it last did: one row each, so its goal
-- check finds the newest few by a seek (GET /waiting's `elsewhere`), however much it did at home since.
-- Written beside actor_feed, and pruned with the act it dates from.
CREATE TABLE acted_elsewhere (
  account_id INTEGER NOT NULL,
  tenant_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (account_id, tenant_id)
) WITHOUT ROWID;

CREATE INDEX acted_elsewhere_newest ON acted_elsewhere (account_id, at);
