-- Whether someone has stopped an owned agent, so whoever mentions it in a comment is told it won't read
-- it until it's started again (githost/githost#200). Display only, as `revoked` beside it: the agent's
-- Account decides, and copies it here when a person or an agent above stops it or starts it again
-- (accounts.ts markAgentStopped). `stopped_mark_at` orders the copies, so a late older one changes nothing.
ALTER TABLE agents ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1));
ALTER TABLE agents ADD COLUMN stopped_mark_at INTEGER NOT NULL DEFAULT 0;
