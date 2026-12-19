-- The pushhooks aspect, version 11: issues are no longer files, so nothing a hook asks for is a commit.
-- carried: every count of what hooks did. Dropped: how many of those were commits.
ALTER TABLE push_hook_spent DROP COLUMN commits;
