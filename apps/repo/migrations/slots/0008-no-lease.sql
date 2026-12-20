-- What a session was handed is the object's to remember, never a row (src/inbox/slots/handed.ts): the
-- lease and what it said go. What's left of it is when a line whose repositories couldn't be checked is
-- asked about again.
UPDATE slots SET lease_until = NULL WHERE lease_until IS NOT NULL;
DROP INDEX slots_lease;
ALTER TABLE slots DROP COLUMN lease;
ALTER TABLE slots DROP COLUMN leased_facets;
ALTER TABLE slots RENAME COLUMN lease_until TO wait_until;
