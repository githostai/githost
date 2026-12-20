-- What the agent that started a session may start agents on (its grant's models and effort), kept
-- for the session's life: every call it makes to Claude at githost's door is held to it. Null in
-- either: nothing limits it, as for a person's start.
ALTER TABLE Session ADD COLUMN limitModels TEXT;
ALTER TABLE Session ADD COLUMN limitEffort TEXT;
