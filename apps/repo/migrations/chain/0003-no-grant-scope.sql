-- What the agent's grant let it see of its Inbox when it last called: its roles say what it reads now
-- (githost#734), and every read of a line asks them.
ALTER TABLE chain DROP COLUMN scope;
