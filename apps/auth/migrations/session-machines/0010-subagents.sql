-- With a yes: what an agent's subagents do goes too (githost/githost#612). A yes from before the question
-- named them didn't cover them, so it stays 0 until the person answers again.
ALTER TABLE MachineAnswer ADD COLUMN subagents INTEGER NOT NULL DEFAULT 0 CHECK (subagents IN (0, 1));
ALTER TABLE MachineChoice ADD COLUMN subagents INTEGER NOT NULL DEFAULT 0 CHECK (subagents IN (0, 1));
-- And whether it did when a session there last asked, so its page can say why what a subagent did isn't here.
ALTER TABLE SessionMachine ADD COLUMN subagents INTEGER NOT NULL DEFAULT 0 CHECK (subagents IN (0, 1));
