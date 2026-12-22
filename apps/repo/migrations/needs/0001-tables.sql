-- How a person's agents stand (githost#157). `needs_sent`: what this Tenant last told each person of the agents
-- it lists, so the same is never sent twice. `needs_told`: at the person's own Tenant, the last word of each
-- Tenant that lists agents of theirs. A Tenant with nothing to say has no row in either.
CREATE TABLE needs_sent (person_id INTEGER PRIMARY KEY, body TEXT NOT NULL);
CREATE TABLE needs_told (
  account_id INTEGER NOT NULL,
  source_id INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (account_id, source_id)
) WITHOUT ROWID;
