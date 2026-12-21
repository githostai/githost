-- RunnerQueue aspect "codespace" v3: how its setup stands, as its githostd last said (lib's machine-setup.ts),
-- as JSON; null: it hasn't said.
ALTER TABLE codespace ADD COLUMN setup TEXT CHECK (setup IS NULL OR json_valid(setup));
