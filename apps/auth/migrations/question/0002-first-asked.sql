-- When a question asked again was first asked: its computer slept, githost gave the question up, and the agent has
-- been held up since then, whatever askedAt says (githost/githost#936). Null: asked once.
ALTER TABLE Question ADD COLUMN firstAskedAt INTEGER;
