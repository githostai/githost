-- The act whose revoke is going down to the agents this account made (@githost/lib/audit Cause, JSON), so each one's
-- audit entry says who really did it, and an organization whose agents it reaches is told once, by whom and why
-- (githost#766). NULL: none is going, or it began before this was kept.
ALTER TABLE TreeState ADD COLUMN cascadeCause TEXT;
