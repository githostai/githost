-- When the owner answered a message by writing under it, and under no other (githost#953). Null for none, and for a
-- message answered otherwise (threads' wrote_to).
ALTER TABLE slots ADD COLUMN answered_at INTEGER;
