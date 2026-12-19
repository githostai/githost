-- The pushhooks aspect, version 9: the agents hooks asked to look now (a notice's, a comment's
-- mentions), which wakes one that's asleep. A hook asks at most WAKES_PER_HOUR an hour here, and its
-- next ask drops what's older. One row a wake and no index beside it: the key is what's counted by.
-- `run` (push_hook_runs) keeps two runs in one millisecond apart.
CREATE TABLE push_hook_wakes (
  hook TEXT NOT NULL,
  at INTEGER NOT NULL,
  run INTEGER NOT NULL,
  agent INTEGER NOT NULL,
  PRIMARY KEY (hook, at, run, agent)
) WITHOUT ROWID;
