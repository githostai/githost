-- Owners of this organization made members, as of `at` (its Tenant's clock): the tokens they made for
-- its agents end, but on agents they head (agents-left-ops.ts), past the cursor `after`. A walk of its
-- own beside MemberLeft's, so neither takes the other's place.
CREATE TABLE OwnerDemoted (
  memberId INTEGER PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL,
  after INTEGER NOT NULL DEFAULT 0
) STRICT;
