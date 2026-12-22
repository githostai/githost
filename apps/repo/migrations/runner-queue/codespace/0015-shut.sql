-- Why it's locked, as its person's Account last said: 'access-ended', its person may no longer open its repository, or
-- 'locked', its person signed out everywhere or the token that made it was revoked. Null while it isn't locked, and
-- until its Account next says anything of one that is.
ALTER TABLE codespace ADD COLUMN shut TEXT CHECK (shut IN ('access-ended', 'locked'));
