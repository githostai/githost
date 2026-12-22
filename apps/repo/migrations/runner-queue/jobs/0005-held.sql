-- A start, wake or renewal its codespace's person held by stopping it, and when they did, ms
-- (src/runner-queue/codespace/codespace-ops.ts): nobody takes it and it starts no container until they let it go on. Null: not held.
ALTER TABLE jobs ADD COLUMN held_at INTEGER;
-- The held ones: let go all at once or an agent's alone, and what the codespace's page shows as held.
CREATE INDEX jobs_held ON jobs (agent_id) WHERE held_at IS NOT NULL AND state != 'done';
