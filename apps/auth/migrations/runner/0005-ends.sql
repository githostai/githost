-- What ends a computer besides its owner or itself (githost#549):
-- - madeWith: the id of the person's own full-access token it was added with, at the person's object; null
--   for one added by a person signed in themselves, and for a container.
-- - endsAt: when it ends, no later than that token as it stood when the computer collected its credential,
--   or earlier if the token's end came earlier since. Null: nothing but a removal ends it.
-- - revokedBy 'token': removed as its token ended. 'adder': removed because whoever added it may no longer
--   add one there (they left the organization, aren't its owner any more, or their account ended).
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
  revokedBy TEXT CHECK (revokedBy IN ('owner', 'self', 'token', 'adder')),
  linked INTEGER CHECK (linked IN (0, 1)),
  linkedAt INTEGER,
  madeWith TEXT,
  endsAt INTEGER,
  CHECK ((kind = 'container') = (agentId IS NOT NULL)),
  CHECK ((kind = 'container') = (hash IS NULL)),
  CHECK (madeWith IS NULL OR (kind = 'local' AND endsAt IS NOT NULL)),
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

-- The live computers one person added here: what ends when they may no longer add one.
CREATE INDEX RunnerAddedBy ON Runner (accountId, createdBy, id) WHERE kind = 'local' AND revokedAt IS NULL;
