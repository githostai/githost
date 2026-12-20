-- The newest version a write has sent to the fact store: what changes next is marked past it, at the
-- time it changed (facts-ops.ts stampOf).
ALTER TABLE facts_state ADD COLUMN sent INTEGER NOT NULL DEFAULT 0;
