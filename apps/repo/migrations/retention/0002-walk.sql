-- Where retention's walk of the slots stands: the last key it read, the oldest slot it kept so far, and
-- when it goes on (null: with the next prune).
ALTER TABLE retention_state ADD COLUMN slots_at INTEGER;
ALTER TABLE retention_state ADD COLUMN slots_after TEXT;
ALTER TABLE retention_state ADD COLUMN slots_oldest INTEGER;
