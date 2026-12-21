-- Org codespaces, version 3: since when each one's person may not use codespaces here, as their Account
-- last heard (githost/program#474): it no longer opens for them, and goes 7 days after. Null while they
-- may. Nothing is filled: a row told before this says it with its Account's next word about it.
ALTER TABLE org_codespaces ADD COLUMN access_ended_at INTEGER;
