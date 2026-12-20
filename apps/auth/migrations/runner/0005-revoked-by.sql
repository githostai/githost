-- Every reason a runner is removed (docs/api/runners.md), in one list:
-- - 'owner': its person or an org owner removed it (DELETE /runners/:id).
-- - 'self': the computer removed itself on its own credential (githost-runner `leave`, POST /runner/leave).
-- - 'adder': at an organization, whoever added it may no longer add one there: they left it, were made
--   a member, or their account was revoked (runner/added-by).
-- - 'token': added with a person's own token, it ended with that token.
-- - 'org': its organization was deleted.
-- SQLite can't change a CHECK in place, so the table is made again and every row carried across as it is.
CREATE TABLE RunnerNext (
  accountId INTEGER NOT NULL,
  id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('local', 'container')),
  capacity INTEGER NOT NULL CHECK (capacity >= 1 AND capacity <= 64),
  hash TEXT UNIQUE,
  agentId INTEGER,
  createdBy INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  lastUsedAt INTEGER,
  revokedAt INTEGER,
  revokedBy TEXT CHECK (revokedBy IN ('owner', 'self', 'adder', 'token', 'org')),
  linked INTEGER CHECK (linked IN (0, 1)),
  linkedAt INTEGER,
  CHECK ((kind = 'container') = (agentId IS NOT NULL)),
  CHECK ((kind = 'container') = (hash IS NULL)),
  PRIMARY KEY (accountId, id)
) STRICT;

INSERT INTO RunnerNext (accountId, id, name, kind, capacity, hash, agentId, createdBy, createdAt, lastUsedAt,
  revokedAt, revokedBy, linked, linkedAt)
SELECT accountId, id, name, kind, capacity, hash, agentId, createdBy, createdAt, lastUsedAt, revokedAt,
  revokedBy, linked, linkedAt
FROM Runner;

DROP TABLE Runner;
ALTER TABLE RunnerNext RENAME TO Runner;

CREATE INDEX RunnerLive ON Runner (accountId, kind, name, id) WHERE revokedAt IS NULL;
CREATE UNIQUE INDEX RunnerAgent ON Runner (accountId, agentId) WHERE agentId IS NOT NULL;
CREATE INDEX RunnerRemoved ON Runner (accountId, revokedAt) WHERE revokedAt IS NOT NULL;
