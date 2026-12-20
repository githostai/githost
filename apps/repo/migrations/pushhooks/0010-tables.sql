-- Push hooks (src/pushhooks/): the repository's .githost/register.ts as registered from its default
-- branch, every run of its hooks, and registrations per day. Named apart from webhooks. Each table has
-- a bound that a write keeps by its key, reading only what it drops.

-- Every hook run githost witnessed, written by githost (never the hook), in the transaction that
-- applied or refused the update. `outcome`: pass, refuse, threw, cut, timeout, skipped,
-- not-reached. `bundle`: the register.ts blob that ran (null for a built-in). The newest
-- RUNS_MAX are kept (pushhooks.ts).
CREATE TABLE push_hook_runs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  ref TEXT NOT NULL,
  old TEXT NOT NULL,
  new TEXT NOT NULL,
  hook TEXT NOT NULL,
  event TEXT NOT NULL,
  outcome TEXT NOT NULL,
  message TEXT,
  ms INTEGER NOT NULL,
  bundle TEXT,
  at INTEGER NOT NULL,
  -- What set a run off when that's no ref update (JSON, @githost/hooks/types RunCause): its ref, old
  -- and new are then ''.
  cause TEXT,
  -- 1: the run is about a release that was a draft, which only those who can write here see. So is what
  -- the hook said of it.
  draft INTEGER NOT NULL DEFAULT 0
);

-- New register.ts registered per UTC day (REGISTERING_PER_DAY). `day`: days since the epoch, UTC.
-- A week is kept.
CREATE TABLE push_hook_registering (
  day INTEGER PRIMARY KEY,
  count INTEGER NOT NULL
);

-- register.ts's `schedule` hooks (program#361), one row each,
-- planned when a registration is written (pushhooks-schedule.ts plan) and run from this object's own
-- actor queue. `due`: when it next runs (ms); a run that's late moves it to the next due time after
-- it ran, so missed runs aren't caught up. `last_*`: its newest run, for whoever reads what's
-- scheduled (GET /push-hooks), null until it has run.
CREATE TABLE push_hook_schedules (
  hook TEXT PRIMARY KEY,
  every TEXT NOT NULL,
  at TEXT NOT NULL,
  due INTEGER NOT NULL,
  last_due INTEGER,
  last_run INTEGER,
  last_at INTEGER,
  last_outcome TEXT
);

-- The agents hooks asked to look now (a notice's, a comment's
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

-- The registration: at most one row, replaced in the transaction of the default-branch update that
-- changed .githost/ (and gone with .githost/). `tree`: the .githost tree it was made from. `code` is
-- last, so reading the matchers never reads through it.
CREATE TABLE push_hook_registration (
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

-- What each hook has done about one thing that sets it off many times (`cause`: a commit's builds, one
-- push's issue files), by the UTC day it did it. Bound: today's and yesterday's, which is how long a
-- limit on one cause holds.
CREATE TABLE push_hook_spent (
  day INTEGER NOT NULL,
  cause TEXT NOT NULL,
  hook TEXT NOT NULL,
  effects INTEGER NOT NULL,
  -- Those of `effects` that were commits.
  commits INTEGER NOT NULL,
  PRIMARY KEY (day, cause, hook)
) WITHOUT ROWID;

-- The agents hooks asked to start (`$.start`), one a run: what a hook's hour is counted by
-- (STARTS_PER_HOUR), and what auth's answer is recorded on once. Bound: a day of each hook's, dropped
-- as it next starts one, and of every hook's as register.ts changes. `agent`: the login the hook's
-- matcher names; `answered`: when auth's answer came, null until then.
CREATE TABLE push_hook_starts (
  hook TEXT NOT NULL,
  run INTEGER NOT NULL,
  agent TEXT NOT NULL,
  at INTEGER NOT NULL,
  answered INTEGER,
  PRIMARY KEY (hook, run)
) WITHOUT ROWID;
