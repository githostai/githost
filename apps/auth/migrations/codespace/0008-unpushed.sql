-- Codespace, version 8: the work in every clone there that no remote has, as its machine found it when it came to
-- rest (lib's machine-unpushed.ts), as JSON; null: it's up, or nobody has looked. For its person only: some may be
-- of other repositories. The git columns are what it says of the codespace's own.
ALTER TABLE Codespace ADD COLUMN unpushed TEXT CHECK (unpushed IS NULL OR json_valid(unpushed));
