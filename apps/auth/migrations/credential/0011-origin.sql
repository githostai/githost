-- Where a personal token's authority came from, when an agent made it with another token: who made the
-- first token in that line, and when. madeBy still says who made this one (the agent). Someone who
-- loses their standing in an organization loses every token that came from one they made for its
-- agents, found by this or by madeBy. Null for a token whose maker is where it began.
ALTER TABLE Token ADD COLUMN originBy INTEGER;
ALTER TABLE Token ADD COLUMN originAt INTEGER;
CREATE INDEX TokenOriginBy ON Token (accountId, originBy) WHERE originBy IS NOT NULL;
