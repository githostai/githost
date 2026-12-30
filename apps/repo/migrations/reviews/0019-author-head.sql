-- The person an agent's pull request answers to, in an organization's Tenant (githost#1207): whoever is at the head of its
-- author's chain. When the change comes to rest, that person's own Tenant is told, and nobody else's. Null for a person's
-- pull request, for one whose author's person isn't known here, and in a person's own Tenant, which looks at all of its own.
-- It stays when its author retires: a finished change outlives the agent that made it.
ALTER TABLE reviews ADD COLUMN author_head INTEGER;

-- One person's open ones in the waiting order, however many others are open.
CREATE INDEX reviews_head_waiting ON reviews (author_head, waiting_since)
  WHERE author_head IS NOT NULL AND kind = 'pull' AND state = 'open';
