-- The pushhooks aspect, version 18: each hook's latest run that failed (githost#574), found by its hook however
-- many runs came after. pushhooks-sql.ts selectFailed asks with these same words, or SQLite reads every run.
CREATE INDEX push_hook_runs_failed ON push_hook_runs (hook, seq)
  WHERE outcome IN ('threw', 'cut', 'timeout') OR substr(message, 1, 12) = 'didn''t start';
