-- The pushhooks aspect, version 22: each hook's latest refusal (githost#881), found by its hook however many runs
-- came after. pushhooks-sql.ts selectRefused and insertRuns ask with these same words, or SQLite reads every run.
CREATE INDEX push_hook_runs_refused ON push_hook_runs (hook, seq) WHERE outcome = 'refuse';
