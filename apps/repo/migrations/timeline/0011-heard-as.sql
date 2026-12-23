-- The delivery that gave the agent the message when it first heard it, as its session's conversation names it (the
-- digits of its ring): its answer is found there by it (githost/githost#874). Null for one heard before this.
ALTER TABLE timeline_message ADD COLUMN heard_as TEXT;
