-- What the person whose computer a session is on calls it, told with their answer (githost/githost#928): for them
-- alone, where `name`, what it calls itself, is for whoever may read the session. Null: they gave it none.
ALTER TABLE SessionMachine ADD COLUMN called TEXT;
