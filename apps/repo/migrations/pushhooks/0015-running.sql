-- The pushhooks aspect, version 14: runs that are recorded before they end (githost#562).

-- 1: the run asked githost for a change while it ran, so it may have made one, however it ended.
ALTER TABLE push_hook_runs ADD COLUMN wrote INTEGER NOT NULL DEFAULT 0;

-- The runs that stopped partway, newest found first: few, among as many runs as are kept.
CREATE INDEX push_hook_runs_stopped ON push_hook_runs (seq) WHERE outcome = 'stopped';
