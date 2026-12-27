-- A count nothing reads or writes since release 72: who has no limit is looked up from the agents' own rows
-- (listing-no-limit). It kept what release 71 last wrote, so it was no longer true (githost/githost#1134).
ALTER TABLE agent_spend_total DROP COLUMN unlimited;
