-- The owner's agents by name, those that can work and the revoked apart (githost#473): a page of either reads its own
-- rows alone, and finding part of a name reads these indexes and no agent's row. Each agent is in one of them.
CREATE INDEX OwnedAgentActive ON OwnedAgent (nameLc) WHERE retiredAt IS NULL AND made = 1 AND revokedAt IS NULL;
CREATE INDEX OwnedAgentRevoked ON OwnedAgent (nameLc) WHERE retiredAt IS NULL AND made = 1 AND revokedAt IS NOT NULL;
