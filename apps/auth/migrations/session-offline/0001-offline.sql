-- When the computer a session sleeps on for being offline left githost, as its queue said (githost/githost#944):
-- the session may have slept long before. Read beside a `wakeRefused` that says the computer went offline, and
-- nothing by itself. Null: not said.
ALTER TABLE Session ADD COLUMN offlineAt INTEGER;
