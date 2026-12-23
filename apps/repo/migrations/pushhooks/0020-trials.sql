-- The pushhooks aspect, version 20: trying a mod before the repository runs it (githost#880).

-- A trial's hook calls githost as a run does, by a row here, for as long as it runs: what the file being
-- tried says its mods may do (JSON), which no registration holds. Null: a run. A trial's `run` is no
-- push_hook_runs.seq, and its writes are stopped where they'd be made.
ALTER TABLE push_hook_calls ADD COLUMN trial TEXT;

-- The register.ts files tried each day, by the digest of their code: each loads a new isolate, as one
-- registered does. Bound: TRIED_PER_DAY a day, and yesterday's go as today's first is added.
CREATE TABLE push_hook_tried (
  -- Days since 1970 (UTC).
  day INTEGER NOT NULL,
  code TEXT NOT NULL,
  PRIMARY KEY (day, code)
) WITHOUT ROWID;
