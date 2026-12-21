-- What ends a computer added with a person's own full-access token (githost#549):
-- - madeWith: the token's id, at the person's object; null for one added by a person signed in themselves,
--   and for one that isn't a computer somebody registered.
-- - endsAt: when it ends, no later than that token as it stood when the computer collected its credential,
--   or earlier if the token's end came earlier since. Null: nothing but a removal ends it.
ALTER TABLE Runner ADD COLUMN madeWith TEXT;
ALTER TABLE Runner ADD COLUMN endsAt INTEGER
  CHECK (madeWith IS NULL OR (kind = 'local' AND endsAt IS NOT NULL));

-- The live computers one person added here: what ends when they may no longer add one.
CREATE INDEX RunnerAddedBy ON Runner (accountId, createdBy, id) WHERE kind = 'local' AND revokedAt IS NULL;
