-- The pulls aspect, version 18: a deleted fork's pull requests here, by number, so its adoption
-- (forks/adopt) finds each next one in a row, however many pull requests the fork had here (#220).
-- One index row for each pull request whose head is gone and not let go; no stored data changes.
CREATE INDEX pulls_gone_head ON pulls (head_repo_id, number) WHERE head_gone_at IS NOT NULL AND let_go_at IS NULL;
