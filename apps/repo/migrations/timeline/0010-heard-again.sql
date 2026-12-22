-- When a message was last given to the agent again, because its session's conversation had lost it:
-- its machine came back from an earlier save (githost/githost#742). Null: never.
ALTER TABLE timeline_message ADD COLUMN heard_again_at INTEGER;
