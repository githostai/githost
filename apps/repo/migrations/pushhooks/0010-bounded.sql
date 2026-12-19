-- The pushhooks aspect, version 10: each table with a bound a write keeps by its key, reading only
-- what it drops, and no row that only says another was written.
-- carried: the registration, the starts and the counts still in their time. Untouched: the schedules,
-- the wakes, and the runs, at most RUNS_MAX by their ids: copying 10,000 of them would hold up whatever
-- woke the object, and their AUTOINCREMENT is wanted, since auth knows a start by its run's id for good
-- and a restore puts the counter back. Dropped: push_hook_pushed, whose job a message's own row does now
-- (@githost/lib queue-sql.ts finish), and the registration's `agent`, which its act says.

-- The registration: at most one row. `code` is last, so reading the matchers never reads through it.
CREATE TABLE push_hook_registration_new (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  tree TEXT NOT NULL,
  -- register.ts's blob; null: `.githost/` has none.
  bundle TEXT,
  -- The registered hooks' matchers (JSON).
  hooks TEXT NOT NULL,
  -- What register.ts declares its mods may do (JSON); null: nothing, and the default holds.
  permissions TEXT,
  -- The act that landed this register.ts (acts): who answers for its hooks.
  act INTEGER NOT NULL,
  -- What landed it: the ref's move, and the pull request if one did (JSON, Landing).
  landing TEXT,
  at INTEGER NOT NULL,
  -- register.ts's stripped JavaScript.
  code TEXT
);
INSERT INTO push_hook_registration_new (id, tree, bundle, hooks, permissions, act, landing, at, code)
  SELECT id, tree, bundle, hooks, permissions, act, landing, at, code FROM push_hook_registration;
DROP TABLE push_hook_registration;
ALTER TABLE push_hook_registration_new RENAME TO push_hook_registration;

DROP TABLE push_hook_pushed;

-- What each hook has done about one thing that sets it off many times (`cause`: a commit's builds, one
-- push's issue files), by the UTC day it did it. Bound: today's and yesterday's, which is how long a
-- limit on one cause holds.
CREATE TABLE push_hook_spent_new (
  day INTEGER NOT NULL,
  cause TEXT NOT NULL,
  hook TEXT NOT NULL,
  effects INTEGER NOT NULL,
  -- Those of `effects` that were commits.
  commits INTEGER NOT NULL,
  PRIMARY KEY (day, cause, hook)
) WITHOUT ROWID;
INSERT INTO push_hook_spent_new (day, cause, hook, effects, commits)
  SELECT at / 86400000, cause, hook, effects, commits FROM push_hook_spent
  WHERE (cause LIKE 'build:%' OR cause LIKE 'push:%') AND at / 86400000 >= unixepoch() / 86400 - 1;
DROP TABLE push_hook_spent;
ALTER TABLE push_hook_spent_new RENAME TO push_hook_spent;

-- The agents hooks asked to start, one a run: what a hook's hour is counted by, and what auth's answer
-- is recorded on once. Bound: a day of each hook's, dropped as it next starts one, and of every hook's
-- as register.ts changes. `answered`: when auth's answer came, null until then.
CREATE TABLE push_hook_starts_new (
  hook TEXT NOT NULL,
  run INTEGER NOT NULL,
  agent TEXT NOT NULL,
  at INTEGER NOT NULL,
  answered INTEGER,
  PRIMARY KEY (hook, run)
) WITHOUT ROWID;
INSERT OR IGNORE INTO push_hook_starts_new (hook, run, agent, at, answered)
  SELECT hook, run, agent, at, answered FROM push_hook_starts;
DROP TABLE push_hook_starts;
ALTER TABLE push_hook_starts_new RENAME TO push_hook_starts;
