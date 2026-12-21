-- Whether the agent said a message it sent asks for an answer it can't go on without (`send`'s asks).
-- Only the sender knows a question from a report, so 0 says nothing either way (githost/githost#653).
ALTER TABLE timeline_message ADD COLUMN asks INTEGER NOT NULL DEFAULT 0;
