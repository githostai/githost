-- The question Claude Code has open in a session (packages/lib/src/session-asking.ts), as JSON, as its runner
-- last said it. It stands while the session sleeps, since nobody answered. Null: none.
ALTER TABLE Session ADD COLUMN asking TEXT;
