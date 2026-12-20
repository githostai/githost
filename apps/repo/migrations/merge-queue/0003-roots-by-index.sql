-- The merge-queue aspect, version 3: reclaim asks, for each id its roots log names, whether a
-- queue entry's head or group base is at it (packs-sql.ts selectRootsAmong). Without an index each
-- question read every entry.
CREATE INDEX merge_queue_head ON merge_queue_entries (head);
CREATE INDEX merge_queue_group_base ON merge_queue_entries (group_base) WHERE group_base IS NOT NULL;
