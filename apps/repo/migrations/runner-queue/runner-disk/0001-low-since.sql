-- When its container's free disk first dropped past a mark whoever made the agent hasn't heard of (ms,
-- disk-ops.ts). They hear once it has been low for a while. Null: there's room, or they've heard.
ALTER TABLE runner ADD COLUMN disk_low_since INTEGER;
