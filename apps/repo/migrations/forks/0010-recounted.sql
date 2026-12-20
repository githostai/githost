-- The mark migration 9 set goes, unread. On githost.ai nothing was left to recount. A repository that goes from
-- before migration 9 straight past this one keeps counting public forks deleted before migration 8: a number shown, no more.
ALTER TABLE fork_count DROP COLUMN recounted;
