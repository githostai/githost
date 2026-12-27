-- 1: how what its person asked for begins, in their own words, while the start waits for their computer (account/run's
-- `asksWords`, with run_asks_lasts): at most 200 characters, for that person alone. Null once nothing is held, for any
-- other ask, and in a row not told since.
ALTER TABLE agent_listing ADD COLUMN run_asks_words TEXT;
