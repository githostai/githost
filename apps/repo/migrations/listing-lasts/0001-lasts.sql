-- 1: the start its person asked for waits for their computer however long that takes (account/run's `asksLasts`, with
-- run_asks_on "computer"); null where it ends by itself after a while, for any other ask, and in a row not told since.
ALTER TABLE agent_listing ADD COLUMN run_asks_lasts INTEGER;
