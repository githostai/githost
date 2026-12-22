-- How an ask ended is told of each by itself, so one that can't be told holds up no other (githost#757). `tell_at`: when
-- it's next tried, and `tell_tries`: how many tries have failed. `agent_told` 1: an agent that was refused has heard,
-- while somebody else still waits to.
ALTER TABLE keys_asks_over ADD COLUMN tell_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE keys_asks_over ADD COLUMN tell_tries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE keys_asks_over ADD COLUMN agent_told INTEGER NOT NULL DEFAULT 0;
DROP INDEX keys_asks_untold;
CREATE INDEX keys_asks_untold ON keys_asks_over (tell_at, id) WHERE untold = 1;
