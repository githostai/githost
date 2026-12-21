-- Why a message to the agent would wait, as its Inbox was last told it (githost#200): a key of the
-- causes table, or null while what's sent to it is taken up. Written only when it changes
-- (session-ops.ts recompact). Nothing to fill: null is "nothing told", and the next change tells it.
ALTER TABLE SessionState ADD COLUMN toldWaits TEXT;
