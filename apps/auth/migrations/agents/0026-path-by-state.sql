-- The owner's tree, those that can work and the revoked apart (githost#1178): a lead with fifty revoked agents was
-- shown them on its first page, and those at work on the next. A page of either reads its own rows alone. Each agent
-- is in one of them.
CREATE INDEX OwnedAgentPathActive ON OwnedAgent (path) WHERE retiredAt IS NULL AND made = 1 AND revokedAt IS NULL;
CREATE INDEX OwnedAgentPathRevoked ON OwnedAgent (path) WHERE retiredAt IS NULL AND made = 1 AND revokedAt IS NOT NULL;
