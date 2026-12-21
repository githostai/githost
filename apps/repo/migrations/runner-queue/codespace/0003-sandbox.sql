-- RunnerQueue aspect "codespace" v3: why Claude Code's sandbox couldn't start there, in its own words, as
-- its githostd last said; null: it runs. Its starts are held while it can't.
ALTER TABLE codespace ADD COLUMN sandbox_refused TEXT;
