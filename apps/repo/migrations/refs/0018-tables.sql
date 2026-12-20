-- The repository's refs and their attributed log. Written only by the refs aspect, inside the
-- transaction of the push, merge or commit that moves them.
CREATE TABLE refs (
  name TEXT PRIMARY KEY,
  oid TEXT NOT NULL,
  -- An annotated tag's target commit, or null.
  peeled TEXT
);

-- What each ref points at, peeled (a tag's commit, else its oid): resolving an abbreviated commit
-- id is two seeks on this index (RefsSql.targetsWithPrefix), never a walk of every ref.
CREATE INDEX refs_target ON refs (COALESCE(peeled, oid));

-- Refs by the commit they're at, and an annotated tag's by its target, so whether a ref write's new
-- tips are roots a clone reaches already (readable-ops visibleAmong) is one probe per tip, never a
-- read of every ref.
CREATE INDEX refs_oid ON refs (oid);

CREATE INDEX refs_peeled ON refs (peeled) WHERE peeled IS NOT NULL;

CREATE TRIGGER ref_facts_ai AFTER INSERT ON refs WHEN substr(new.name, 1, 13) <> 'refs/reviews/' BEGIN
  UPDATE ref_facts SET refs = refs + 1 WHERE one = 1;
END;

CREATE TRIGGER ref_facts_ad AFTER DELETE ON refs WHEN substr(old.name, 1, 13) <> 'refs/reviews/' BEGIN
  UPDATE ref_facts SET refs = refs - 1 WHERE one = 1;
END;

-- Every ref update, in order, with who made it: acceptance's GET /log.
CREATE TABLE ref_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ref TEXT NOT NULL,
  old TEXT NOT NULL,
  new TEXT NOT NULL,
  agent_id INTEGER,
  agent_owner_id INTEGER,
  -- What they could do, whom they answered to, and what set it off (acts).
  act INTEGER NOT NULL,
  at INTEGER NOT NULL,
  -- Beside who: why (a push, a merge, a fork …), and the push's session option.
  reason TEXT NOT NULL DEFAULT 'push',
  session TEXT,
  -- Which updates replaced their old tip (a deletion, or a forced update) rather than building on it,
  -- so GET /log can leave out what was taken back for a reader who can't write here. kept_tips can't
  -- say it: a tip leaves that table when it expires or is removed for good.
  replaced INTEGER NOT NULL DEFAULT 0
);

-- One ref's history, newest first (GET /log?ref=), and the latest update of a ref.
CREATE INDEX ref_log_ref ON ref_log (ref, seq);

-- A ref's latest replacement: one seek a ref.
CREATE INDEX ref_log_replaced ON ref_log (ref, seq) WHERE replaced = 1;

-- The log by the tip each update set, for a cover's packs since (program
-- projects/platform/notebooks/cover-flight.md, "A cover built for a tip that has since moved"). A
-- since-pack's bottom is the tip a push built on; selectHeldTips finds the updates that set it, one
-- probe each, to prove the cover holds it.
CREATE INDEX ref_log_new ON ref_log (new);

CREATE TRIGGER ref_facts_push AFTER INSERT ON ref_log
  WHEN new.reason = 'push'
    AND (substr(new.ref, 1, 11) = 'refs/heads/' OR substr(new.ref, 1, 10) = 'refs/tags/')
    AND substr(new.ref, 1, 29) <> 'refs/heads/gh-readonly-queue/' BEGIN
  UPDATE ref_facts SET last_push_ref = new.ref, last_push_agent = new.agent_id WHERE one = 1;
END;

-- Who first pushed each commit (provenance's and the record's source).
CREATE TABLE commit_pushes (
  oid TEXT PRIMARY KEY,
  agent_id INTEGER,
  act INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  -- Provenance (docs/api/provenance.md): beside who first pushed each commit, the account it acted for,
  -- and why: the session stored with it (write-once), how it came (push, api, rebase, squash) and, for a
  -- server rebase, the commit it was rewritten from.
  owner_id INTEGER,
  session TEXT,
  session_via TEXT,
  origin TEXT,
  -- The ref that carried each commit in (provenance's "pushed to"), set by the write that first
  -- recorded the commit. Null where it isn't known: rows from before this was kept, and a
  -- commit a push of several refs carried whose ref the push didn't settle (provenance-ops.ts).
  ref TEXT,
  -- What a commit githost wrote for someone is, beside who brought it in, for whoever reads the commit
  -- later (the record pass raises issue events from it, one commit at a time). `written_as` 'issue': an
  -- issue or a comment, which starts no push workflow and no `pushed` hook.
  written_as TEXT CHECK (written_as IN ('issue')),
  -- An issue, a comment or a question githost wrote as a commit changes no code, so it stands for the
  -- commit under it: checks and approvals there hold here. `stands_for` is that commit, already followed
  -- through any such commits between, so a reader takes one row and never walks history. Set only by an
  -- issue route as it makes the commit, once every path it writes is an issue's or a question's Markdown.
  -- `stands_since`: how many such commits are between, this one included.
  stands_for TEXT,
  stands_since INTEGER,
  -- Whether a commit is a squash githost made of a pull request's commits (a merge or the merge queue's
  -- landing). Its Agent-Session trailers are the squashed commits' and the pull's stored sessions, which
  -- provenance shows `via: "squash"` (docs/api/provenance.md). 0: any other.
  squashed INTEGER NOT NULL DEFAULT 0
);

-- Kept tips (undo, docs/api/archived-refs.md): every tip a deletion or a non-fast-forward update
-- replaces is kept for the restore window (90 days), keyed by the ref_log row of the update that
-- replaced it. Not refs: the advertisement and every ref read never see them, with no filtering.
-- The packs' rewrite counts them as roots while they're kept (plat-pack's reclaim).
CREATE TABLE kept_tips (
  seq INTEGER PRIMARY KEY,
  ref TEXT NOT NULL,
  oid TEXT NOT NULL,
  -- An annotated tag's target commit, or null.
  peeled TEXT,
  at INTEGER NOT NULL
);

CREATE INDEX kept_tips_ref ON kept_tips (ref, seq);

CREATE INDEX kept_tips_at ON kept_tips (at);

-- Kept tips by the commit they're at, and by an annotated tag's target, so whether an id is a kept tip
-- (a read by id, PacksSql.selectRootsAmong) is a probe, never a read of every kept tip.
CREATE INDEX kept_tips_oid ON kept_tips (oid);

CREATE INDEX kept_tips_peeled ON kept_tips (peeled) WHERE peeled IS NOT NULL;

-- When the expiry pass next has work: one row while a refs/expire-kept message is queued.
CREATE TABLE kept_expiry (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  due INTEGER NOT NULL,
  -- An administrator's expiry (POST /refs/kept/expire). Kept tips kept at or before `asked` expire
  -- on the next pass, not only those past the restore window; null once the pass that took them
  -- finishes, or when none was asked.
  asked INTEGER
);

-- Provenance for pull requests: how many sessions each pull has been given, all told. pull_sessions
-- keeps the newest 20 (provenance-sql.ts MAX_PULL_SESSIONS); this count says how many there were,
-- so a read reports the ones dropped rather than hiding them.
CREATE TABLE pull_session_counts (
  number INTEGER PRIMARY KEY,
  total INTEGER NOT NULL
);

-- What the Tenant's listing shows of the refs (repo/facts), kept by triggers in one row, so
-- every push reads one row and never counts refs or scans the log. `refs` counts refs but review
-- refs (refs/reviews/*, which every revision of every pull keeps); `last_push_ref` and
-- `last_push_agent` are the latest push to a ref that isn't one.
CREATE TABLE ref_facts (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  refs INTEGER NOT NULL,
  last_push_ref TEXT,
  last_push_agent INTEGER
);

INSERT INTO ref_facts (one, refs) VALUES (1, 0);

-- Who removed kept tips for good before they expired, and when (DELETE /refs/kept, POST
-- /refs/kept/expire). A force push loses nothing for 90 days; a removal does, so it leaves a trace.
-- Never the tip's id: what was removed is not to be pointed at. Nothing prunes it.
CREATE TABLE kept_removals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- The ref the tip was on, and when it was replaced; both null when every tip was asked for.
  ref TEXT,
  replaced_at INTEGER,
  -- How many were removed.
  tips INTEGER NOT NULL,
  -- Null: a site administrator's expiry.
  account_id INTEGER,
  owner_id INTEGER,
  at INTEGER NOT NULL
);
