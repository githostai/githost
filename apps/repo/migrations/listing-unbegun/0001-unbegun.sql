-- 1: an agent's last session went with its codespace before a conversation began in it, as its Account told
-- (account/run's `unbegun`); null where one began, and in a row not told since.
ALTER TABLE agent_listing ADD COLUMN run_unbegun INTEGER;
