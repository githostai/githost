-- Whoever the agent asked has written back, and it hasn't gone on yet (account/run's `answered` and
-- `answeredAt`): it waits for them no more, so its ask is null while these say so (githost#666). A row's
-- next run fills them, so nothing is filled here.
ALTER TABLE agent_listing ADD COLUMN run_answered INTEGER;
ALTER TABLE agent_listing ADD COLUMN run_answered_at INTEGER;
