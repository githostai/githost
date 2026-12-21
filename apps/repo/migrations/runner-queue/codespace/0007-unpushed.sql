-- RunnerQueue aspect "codespace" v7: the work there that no remote has, as its githostd found it when it came to
-- rest (lib's machine-unpushed.ts), as JSON; null: it's up, or nobody has looked.
ALTER TABLE codespace ADD COLUMN unpushed TEXT CHECK (unpushed IS NULL OR json_valid(unpushed));
