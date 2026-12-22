-- With a yes: the pictures an agent looks at go too (githost/githost#764). A yes from before this was
-- to the words alone, so it stays 0 until the person answers again, having been asked about pictures.
ALTER TABLE MachineAnswer ADD COLUMN pictures INTEGER NOT NULL DEFAULT 0 CHECK (pictures IN (0, 1));
ALTER TABLE MachineChoice ADD COLUMN pictures INTEGER NOT NULL DEFAULT 0 CHECK (pictures IN (0, 1));
