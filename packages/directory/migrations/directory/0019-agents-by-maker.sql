-- Who an agent made, and down from there: what a revoke of a person stops (org-owners.ts
-- agentsBelow), read before it's done. Without this each step down reads every agent there is.
CREATE INDEX agents_maker ON agents (maker_id) WHERE maker_id IS NOT NULL;
