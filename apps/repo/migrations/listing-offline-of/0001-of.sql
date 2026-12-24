-- 1: whose computer it is that an agent waits for (run_offline), by account id, as its Account told; null where it
-- waits for none, and in a row not told since.
ALTER TABLE agent_listing ADD COLUMN run_offline_of INTEGER;
