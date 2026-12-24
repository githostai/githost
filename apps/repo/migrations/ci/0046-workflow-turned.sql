-- Who last turned a workflow off or on, and when. Null for one nobody has since githost kept it, and the
-- person null for what githost did itself (a quiet repository's, a fork's) or a workflow's token did.
ALTER TABLE ci_workflows ADD COLUMN turned_by_id INTEGER;
ALTER TABLE ci_workflows ADD COLUMN turned_by_owner_id INTEGER;
ALTER TABLE ci_workflows ADD COLUMN turned_at INTEGER;
