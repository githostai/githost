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
