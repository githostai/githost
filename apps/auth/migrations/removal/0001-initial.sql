-- The removal aspect of the Account Domain (src/removal/): a person nobody ever used, taken away by a
-- site administrator (githost#320). One row while it's being done and for ever once it is; none on any
-- other account. The account is revoked for as long as the row is here.
CREATE TABLE Removal (
  accountId INTEGER PRIMARY KEY,
  -- What's next: 'directory' (what it holds elsewhere is read and its login let go: the step that may
  -- still leave the account as it was), 'signin' (its ways to sign in go), 'record' (the
  -- administrator's audit log hears), 'invitations' (those waiting for it are withdrawn), 'done'.
  step TEXT NOT NULL CHECK (step IN ('directory', 'signin', 'record', 'invitations', 'done')),
  -- The administrator's act (@githost/lib/audit AuditCause, JSON), and its id: a step queued for an
  -- earlier removal, which left the account as it was, finds another here and does nothing.
  act TEXT NOT NULL,
  cause TEXT NOT NULL,
  startedAt INTEGER NOT NULL
) STRICT;
