-- Whom each account or organization blocks (githost/githost#1176): a copy of its Tenant's list, which stays the one that
-- decides who may act on what it owns. An Inbox reads this one, since what reaches it comes from anywhere and its owner's
-- Tenant isn't asked. blocked_id: a person, or an agent blocked by its own login.
CREATE TABLE blocks (
  owner_id INTEGER NOT NULL,
  blocked_id INTEGER NOT NULL,
  PRIMARY KEY (owner_id, blocked_id)
) STRICT, WITHOUT ROWID;
