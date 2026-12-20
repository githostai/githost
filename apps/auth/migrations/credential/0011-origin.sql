-- Where a personal token's authority came from, when an agent made it with another token: who made the
-- first token in that line, and when. madeBy still says who made this one (the agent). Someone who
-- loses their standing in an organization loses every token that came from one they made for its
-- agents, found by this or by madeBy. Null for a token whose maker is where it began.
ALTER TABLE Token ADD COLUMN originBy INTEGER;
ALTER TABLE Token ADD COLUMN originAt INTEGER;
-- Both hold only the live ones, by when they were made, so finding a page of someone's reads that page
-- and not every token they ever made here.
DROP INDEX TokenMadeBy;
CREATE INDEX TokenMadeBy ON Token (accountId, madeBy, createdAt)
  WHERE madeBy IS NOT NULL AND kind = 'p' AND revokedAt IS NULL;
CREATE INDEX TokenOriginBy ON Token (accountId, originBy, originAt)
  WHERE originBy IS NOT NULL AND kind = 'p' AND revokedAt IS NULL;
-- When an account's live tokens end, the last of them: looked up after every change to one.
CREATE INDEX TokenEnd ON Token (accountId, expiresAt) WHERE kind = 'p' AND revokedAt IS NULL;
