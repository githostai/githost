-- The deletion aspect of the Account Domain (src/deletion/, githost/githost#362), at an organization's
-- own object: an owner deleted it, and it's restorable until `until`. One row while the mark stands;
-- a restore deletes it, and the audit log keeps both acts. Every request but its owners' Restore
-- finds the organization gone (deletion-ops.ts), and no agent of its is made.
CREATE TABLE OrgDeletion (
  accountId INTEGER PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL,
  byId INTEGER NOT NULL,
  -- Their login then: what the organization's page says of who deleted it.
  byLogin TEXT NOT NULL,
  until INTEGER NOT NULL
) STRICT;
-- The walk over the organization's agents that a delete, a restore or "stop its working agents first"
-- starts (deletion-ops.ts step), a page of DELETION_PAGE a step: `stop` goes through OwnedAgent in id order, stopping and revoking each;
-- `restore` goes through OrgDeletionRevoked, giving back what it took; `pause`
-- goes through OwnedAgent, stopping those with a session open, their work pushed. `after` is the last id done.
-- One row while one runs; a newer act replaces it.
CREATE TABLE OrgDeletionWalk (
  accountId INTEGER PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('stop', 'restore', 'pause')),
  after INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
) STRICT;
-- The agents the delete revoked, which a restore un-revokes, and no other: one revoked before it stays so.
CREATE TABLE OrgDeletionRevoked (
  agentId INTEGER PRIMARY KEY NOT NULL
) STRICT;
-- The agents a walk comes back to once it has gone through the rest: one that didn't answer, asked again
-- from `askAt` until it does, and one made as the walk passed it by. A new walk starts with none.
CREATE TABLE OrgDeletionMissed (
  agentId INTEGER PRIMARY KEY NOT NULL,
  askAt INTEGER NOT NULL
) STRICT;
CREATE INDEX OrgDeletionMissedByAskAt ON OrgDeletionMissed (askAt);
