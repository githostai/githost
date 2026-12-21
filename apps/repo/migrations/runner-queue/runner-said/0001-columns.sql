-- Whether Claude Code is signed in on a self-hosted runner, as githostd last reported it (null: it hasn't
-- said), and what its owner's Account was last told it says of itself (said-actor.ts), as JSON.
ALTER TABLE runner ADD COLUMN claude_signed_in INTEGER CHECK (claude_signed_in IN (0, 1));
ALTER TABLE runner ADD COLUMN said_told TEXT;
