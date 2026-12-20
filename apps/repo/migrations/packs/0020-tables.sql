-- The pack aspect's tables: the repository's packs, the ones waiting to be deleted, the pushes
-- between start and commit, and its named work.

-- The live packs, oldest first by seq. `duplicates` > 0 when a pack may share objects with another
-- (it can't be streamed as is). `bottom` and `heads` are its cut (comma-separated oids), recorded only
-- for a pack with no duplicates; `merged`, a repack's inputs (comma-separated keys).
CREATE TABLE packs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  objects INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  duplicates INTEGER NOT NULL DEFAULT 1,
  agent TEXT NOT NULL,
  at INTEGER NOT NULL,
  bottom TEXT,
  heads TEXT,
  merged TEXT,
  -- A pack may hold commits no ref reaches: a push stores one pack for all its refs, so when some are
  -- refused, their commits are listed with the rest. `stray` names those tips (comma-separated oids,
  -- or `unknown`), null when there are none. A fetch never streams such a pack: the engine builds what
  -- the wants reach. It clears as refs reach the tips, or when reclaim finds or leaves nothing
  -- unreachable in the pack.
  stray TEXT,
  -- What a clone carries (program design/clone-carries.md, step 2). A deleted or force-pushed branch's
  -- commits stay for the restore window, kept by their kept tips, and so do the commits only drafts,
  -- open decisions and the merge queue reach. No clone or fetch may be given them, and reads by id,
  -- pushes' checks of what they build on aside, still find them.
  --
  -- `hidden`: a pack of what only those roots reach, which a rewrite split off. Clones, fetches and
  -- pushes never see it; repacks never merge it; the engine builds from it when a want needs it.
  hidden INTEGER NOT NULL DEFAULT 0,
  -- A pack only the set in force vouches for, whatever its seq: a merge of packs the set judged,
  -- some holding what it found unreachable, with packs listed since.
  judged INTEGER NOT NULL DEFAULT 0
);

-- Packs no ref needs any more, deleted from R2 after the grace by collect.
CREATE TABLE pack_garbage (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  reason TEXT
);

-- A push between /git/receive/start and /git/receive/commit (system-design.md, Push): its pack's
-- key, the Tenant's reservation, and when it expires unless committed (packs/receive-expire).
CREATE TABLE receives (
  id TEXT PRIMARY KEY,
  pack_key TEXT NOT NULL,
  reservation TEXT NOT NULL,
  exp INTEGER NOT NULL,
  -- A receive remembers the claim that started it (a SHA-256 of the token) and when, so its commit
  -- can present that same claim after the claim's own 60 s life: a push may take longer than that.
  seal_hash TEXT,
  started_at INTEGER,
  -- What a push reserved at the Tenant before its size was known (git-receive.ts pushReservation):
  -- a pack stored bigger than it reserves the rest at commit, or is refused. Null: a receive sized
  -- otherwise (an import's completed object, a merge's or a fork's own).
  reserved INTEGER,
  -- A receive remembers the packs listed when it opened (comma-separated keys): its pack is counted as
  -- having duplicates when a pack listed since may share objects with it (insertPack's `known`). Null
  -- for a receive that doesn't say: then the packs its check used.
  listed TEXT,
  -- A push whose pack goes to R2 before the engine sees it (push-via-r2.md): the multipart upload its
  -- start made, which the receive owns until it ends. The receive's expiry aborts it, so no upload is
  -- left that nothing will end. Null: none (the engine stores the pack, or one put does).
  upload_id TEXT,
  -- A file uploaded from a repository's page before its commit (githost/githost#286): a receive whose pack
  -- holds that one blob (commits/blob-pack.ts). `staged_by` is the account that staged it, the only one
  -- whose commit may name it; `blob` is the blob's id, set once its pack is stored. Its commit takes the
  -- receive and records the pack; its expiry collects the pack and releases its bytes, as a push's does.
  staged_by INTEGER,
  blob TEXT
);

-- The aspect's named work. The row `forget` holds, in `cursor`, the keys every grant's
-- scope.forget names until the engine echoes them in `forgotten` (a JSON array).
CREATE TABLE pack_work (
  name TEXT PRIMARY KEY,
  due_at INTEGER,
  cursor TEXT
);

-- The pack aspect's Container jobs (design/repo-packs.md, "A Container job"): one row per repack,
-- scan or rewrite repo started on EngineDomain. `state` runs running → reported → swapped or refused
-- (a refusal may come straight from running, at the deadline). `inputs`: the packs it replaces (a
-- JSON array of keys); `output_key`: the pack it stores, garbage unless swapped in; `roots_hash`: the
-- roots a rewrite walked from, rechecked at its swap; `result`: the engine's report (PackJobReport's
-- result, JSON). At most one is running at a time (the unique index).
CREATE TABLE pack_jobs (
  job_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL,
  inputs TEXT NOT NULL,
  output_key TEXT,
  roots_hash TEXT,
  started_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  result TEXT,
  -- A scan's set while it runs: the key it's stored under, and the seq as its roots' copy began.
  reach_key TEXT,
  reach_seq INTEGER
);

CREATE UNIQUE INDEX pack_jobs_running ON pack_jobs (state) WHERE state = 'running';

-- The newest pack jobs by start (packs-sql.ts selectLastEndedKind, selectLastReclaimJob, the removed
-- listing's): read from the newest down, not across every job the repository ever ran.
CREATE INDEX pack_jobs_started ON pack_jobs (started_at);

-- Reclaim (design/repo-packs.md, "Reclaim"): the last scan's result per pack, and the roots the
-- running rewrite walked from.
--
-- pack_live: a pack as the scan found it. `live`, its bytes reachable that no older pack holds;
-- `unreachable`, those nothing reaches; `duplicates`, how many of its entries an older pack holds
-- (exact). What's neither live nor unreachable is duplicated. reclaimPick reads it.
CREATE TABLE pack_live (
  key TEXT PRIMARY KEY,
  bytes INTEGER NOT NULL,
  live INTEGER NOT NULL,
  unreachable INTEGER NOT NULL,
  duplicates INTEGER NOT NULL,
  at INTEGER NOT NULL,
  -- Of a pack's live bytes, those only such roots reach (the scan's `hidden`).
  hidden INTEGER NOT NULL DEFAULT 0
);

-- The roots the running rewrite job was given (at most one job runs). Its swap goes ahead only when
-- every root now is among them: a root that moved since (a push, a new pull head) may reach objects
-- the rewrite didn't keep. Rows, not a hash: the swap compares sets in one transaction, no await.
CREATE TABLE pack_job_roots (
  oid TEXT PRIMARY KEY,
  -- Whether a job's root is one a clone may reach (a ref's, a pull request's head here): the roots
  -- object lists those first, and says how many.
  visible INTEGER NOT NULL DEFAULT 0
);

-- pack_job_roots is kept between jobs from here on, and brought up to date before each rather than
-- cleared and copied whole (reclaim-ops.ts copyRoots): each job writes the roots that changed, not
-- every root. Its roots object lists the visible roots first, each part by oid (selectRootsPage),
-- which this index reads a page at a time, rather than sorting the whole table for every page.
CREATE INDEX pack_job_roots_visible ON pack_job_roots (visible, oid);

-- Removing a commit for good (packs/removal-ops.ts; program design/remove-commit.md): one row a
-- removal. `commit_oid` is what was asked to go, held while the removal runs and readable by
-- administrators only. Each step is a pack job of kind `reaches`: `job_id` is the one running now
-- (null between steps), and the look's and the count's answers stay on their jobs' rows
-- (`look_job_id`, `count_job_id`). `state`, in order:
--   looking: what's in the way (branches, tags, open pulls...), with the look for copies;
--   shown: something is in the way, or the look couldn't tell; nothing changed, and it ends here;
--   counting: nothing is in the way, and what confirming lets go of is being counted;
--   ready: counted, waiting for an administrator to confirm;
--   confirmed: an administrator agreed to let go of everything that holds it but is in no one's
--     way (`confirmed_by_*`: an account, always), and rounds of a look at everything that stays let go of each holder
--     named (`rounds`, `let_go`) until nothing does;
--   stopped: a round found something in the way after all (a branch pushed since, a pull reopened);
--   clearing: nothing that stays holds it; review comments whose commit descends from it have
--     their diff hunks cleared (`comments_cleared`; `comments_unchecked` couldn't be read);
--   removing: released, waiting for reclaim to drop it;
--   refused: not a commit stored here; failed: a step couldn't run.
-- (gone comes with the check at the end.)
CREATE TABLE commit_removals (
  id INTEGER PRIMARY KEY,
  commit_oid TEXT,
  state TEXT NOT NULL CHECK (
    state IN (
      'looking',
      'shown',
      'counting',
      'ready',
      'confirmed',
      'stopped',
      'clearing',
      'removing',
      'gone',
      'refused',
      'failed'
    )
  ),
  asked_by_id INTEGER NOT NULL,
  asked_by_owner_id INTEGER,
  asked_at INTEGER NOT NULL,
  job_id TEXT,
  look_job_id TEXT,
  count_job_id TEXT,
  confirmed_by_id INTEGER,
  confirmed_by_owner_id INTEGER,
  confirmed_at INTEGER,
  rounds INTEGER NOT NULL DEFAULT 0,
  clears INTEGER NOT NULL DEFAULT 0,
  let_go INTEGER NOT NULL DEFAULT 0,
  comments_cleared INTEGER NOT NULL DEFAULT 0,
  comments_unchecked INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

-- At most one removal is under way at a time: its steps take the repository's one pack job.
CREATE UNIQUE INDEX commit_removals_under_way ON commit_removals ((0))
WHERE
  state IN ('looking', 'counting', 'confirmed', 'clearing', 'removing');

-- A clone's cover (packs/cover-ops.ts; program design/clone-cover.md): one pack of everything the
-- advertised refs reached when its roots were read, built by the engine as a job and stored at `key`,
-- which every full clone streams when the live packs can't be streamed as they are. At most one is
-- being built and one is ready.
--   packs: the live keys it was built from (JSON); it's served only while every one is still live,
--     so the packs listed since hold nothing it does (their duplicates were counted against these);
--   log_seq: ref_log's last seq as its roots were read; it's served only while no ref has moved
--     away since (refs-sql.ts movedAwaySince), so it never carries what no ref reaches;
--   state: running (its job), reported, ready, failed, or dropped (its key is garbage).
CREATE TABLE pack_covers (
  id INTEGER PRIMARY KEY,
  job_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (
    state IN ('running', 'reported', 'ready', 'failed', 'dropped')
  ),
  key TEXT NOT NULL,
  packs TEXT NOT NULL,
  log_seq INTEGER NOT NULL,
  objects INTEGER,
  bytes INTEGER,
  started_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  result TEXT,
  error TEXT,
  -- A cover in two parts (program design/cover-base.md; packs/cover-ops.ts): a full clone streams a
  -- base, a rest, then the packs listed since.
  --   kind 'base': what one ref (the default branch as it was built) reached, its pack index stored
  --     beside it. Served while that ref (`ref`) hasn't moved away from `tip`: other refs' moving
  --     leaves it standing, since that ref still reaches all it holds.
  --   kind 'rest': what the advertised refs reach beyond its base's tip, less what the base holds
  --     (`base_id`), served beside that base only, under a whole cover's rules. One with
  --     no base is a whole cover.
  -- At most one of each kind is being built, and one of each is ready: a rest is built in seconds
  -- while a base is rebuilt beside the one serving.
  kind TEXT NOT NULL DEFAULT 'rest' CHECK (kind IN ('base', 'rest')),
  ref TEXT,
  tip TEXT,
  base_id INTEGER,
  -- A base's rest floor (packs/cover-ops.ts REBASE_SHARE): the bytes of the first rest that went ready
  -- beside it. A rest asks for a new base only once it has grown past REBASE_SHARE of the base since that
  -- floor, and the default branch has moved past the base's tip. What a rest holds beyond what the
  -- default branch reaches (other heads' history) is in the floor already, so it never asks for a base
  -- that would hold the same as this one.
  rest_floor INTEGER,
  -- A ready rest's reach check (packs/cover-ops.ts reach): a clone ref that moves away (a deletion, a
  -- forced update) doesn't drop the rest at once. It's suspended (checking_seq: the last ref_log row
  -- the check covers) and the engine asked whether the clone refs as they are now still reach each tip
  -- that moved away. Where they all do, nothing the rest holds became unreachable, and it serves again,
  -- every row up to cleared_seq checked, as for a branch deleted once it landed.
  cleared_seq INTEGER,
  checking_seq INTEGER,
  -- A whole cover built as a flight (packs/cover-ops.ts, program cover-flight.md): its key is its parts'
  -- prefix, `<repo>/cover-<ms>-<uuid>`, its parts after the first `flight_size` bytes each, and, once
  -- ready, how many there are (`parts`): concat reads each with one get, and collect deletes each.
  -- NULL for a cover stored whole.
  flight_size INTEGER,
  parts INTEGER,
  -- A whole cover re-headed from the stored packs (packs/cover-ops.ts reheadDeclined, the engine's
  -- rehead.rs): its `packs` are the visible packs it copies, oldest first, and it holds everything they
  -- do, so every advertised ref's move away is checked against it, not only a clone ref's.
  reheaded INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX pack_covers_building ON pack_covers (kind)
WHERE
  state IN ('running', 'reported');

CREATE UNIQUE INDEX pack_covers_ready ON pack_covers (kind)
WHERE
  state = 'ready';

-- The advertised oids a cover is of: a full clone's haves against the packs listed since.
CREATE TABLE pack_cover_heads (
  cover_id INTEGER NOT NULL,
  oid TEXT NOT NULL,
  PRIMARY KEY (cover_id, oid)
) WITHOUT ROWID;

-- What a read by id may be given (program design/clone-carries.md, steps 3 and 4): what the last
-- scan's roots reached, a sorted set of ids the engine stores in R2 beside the packs, and what the
-- packs listed since that scan hold.
--
-- The set in force: its key, and the highest pack seq listed before the scan began copying its
-- roots. A pack with a higher seq was listed since.
CREATE TABLE pack_reach (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL
);
