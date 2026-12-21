-- The session aspect of the Account Domain (src/session/).
--
-- At an agent's own object: its sessions, each one conversation on one of its owner's runners, the
-- record of what is (the runner's RunnerQueue holds what githost wants on the runner). At most one
-- is live (starting, running or asleep); a stopping one may overlap the next while a renew runs.
CREATE TABLE Session (
  accountId INTEGER NOT NULL,
  id TEXT NOT NULL,
  runner TEXT NOT NULL,
  -- The runner's owner: the agent's owner, a person or an organization.
  runnerOwnerId INTEGER NOT NULL,
  harness TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'asleep', 'stopping', 'ended')),
  since INTEGER NOT NULL,
  startedAt INTEGER NOT NULL,
  startedBy INTEGER NOT NULL,
  -- JSON, Session.Goal; null for none.
  goal TEXT,
  message TEXT,
  -- The session this one renewed (a fresh start), and the stopped one whose conversation it resumes.
  renews TEXT,
  resumes TEXT,
  -- Whether it resumed: null until its runner answers, or when it resumes none.
  resumed INTEGER CHECK (resumed IN (0, 1)),
  freshWhy TEXT,
  nativeId TEXT,
  workdir TEXT,
  endedAt INTEGER,
  endedWhy TEXT,
  -- Running, but nothing takes its deliveries (since when); null once it moves.
  unheardAt INTEGER,
  goalSetAt INTEGER NOT NULL,
  goalSetBy INTEGER NOT NULL,
  -- 0 at start, one more each time the goal is set anew.
  goalVersion INTEGER NOT NULL,
  -- Who asked it to end (stop, renew); null when its runner ended it, or it hasn't.
  endedBy INTEGER,
  -- Who last woke it and when ("Woken by …"): the author a wake was judged for, or whoever woke
  -- it by hand; null until something does.
  wokenBy INTEGER,
  wokenAt INTEGER,
  -- JSON, the runner's kept work at its end (lib's Inbound.KeptWork[]).
  kept TEXT,
  -- The RunnerQueue outbox seq of the last move applied: a move at or below it changes nothing.
  lastMoveSeq INTEGER NOT NULL,
  -- Why its runner last refused to wake an asleep session; null once it has run again, or if none did.
  wakeRefused TEXT,
  -- What started a session when no one asked by hand: a repository's mod (register.ts's $.start), as
  -- JSON Session.Cause. Null for a start by hand.
  cause TEXT,
  -- Asleep until then, on a limit of its owner's Claude (a usage limit's reset): not woken before it,
  -- and woken by githost then. Null otherwise.
  waitsUntil INTEGER,
  -- When the agent's home was first told a moment of this session (the timeline's session kind), so a
  -- session that began before githost kept moments is said to be at work at its next move, rather than
  -- read as no session at all. Null until then.
  momentToldAt INTEGER,
  -- What a start by hand was asked, as a key (session-ops.ts startKey): the same start asked again while
  -- this session is live answers it, and another start is busy. Null for a mod's start and for sessions
  -- from before this was kept.
  startKey TEXT,
  -- The session's Remote Control link (https://claude.ai/code/…) as its runner last said it; null
  -- while it has none. Shown only to the person whose Claude login it runs on (session-ops.ts
  -- withLink).
  remoteControlUrl TEXT,
  -- What a session is doing, as its plugin last said, or as its last call to Claude shows: since when,
  -- by its own clock when (a late report changes nothing a newer one said), and when githost heard it.
  activity TEXT CHECK (activity IN ('working', 'idle')),
  activitySince INTEGER,
  activityAt INTEGER,
  -- 1: its calls to Claude pass githost's own door, which counts what each cost. Its plugin's reports
  -- then say only what it's doing. 0: it runs on a computer or on a person's own sign-in, and its
  -- plugin's reports are what it spent.
  metered INTEGER NOT NULL DEFAULT 0 CHECK (metered IN (0, 1)),
  -- The comment, review or line comment that last woke it (lib's Inbound.WakeFrom, as JSON), set with
  -- wokenBy: null when what woke it wasn't one (a wake by hand, a message, githost itself).
  wokenFrom TEXT,
  -- What each session runs on, and where each came from. Null until its start has been prepared, and
  -- for a session from before this was kept.
  model TEXT,
  effort TEXT,
  modelFrom TEXT CHECK (modelFrom IN ('chosen', 'role', 'creator', 'default')),
  effortFrom TEXT CHECK (effortFrom IN ('chosen', 'role', 'creator', 'default')),
  -- What the session's newest answer really ran on, which can differ from what it was started on
  -- (Session.model and effort). ranModel is null until its runner says; with it there, a null ranEffort
  -- means that model has no effort setting.
  ranModel TEXT,
  ranEffort TEXT,
  -- When someone first asked the session to stop: only what's addressed to the agent after it starts it
  -- again. Null for one nobody stopped, and for one stopped before this was kept.
  stoppingAt INTEGER,
  -- Where the session runs: 'codespace' in githost's own container, 'computer' on a person's. Null for one
  -- started before this was kept, where its sentences say "its machine".
  place TEXT,
  -- What else woke it, as JSON {count, also}: how many waiting lines others caused, and what the session
  -- names of the rest (at most Inbound.WAKE_ALSO). Null when one woke it.
  wokenAlso TEXT,
  PRIMARY KEY (accountId, id)
) STRICT;

CREATE UNIQUE INDEX SessionOneLive ON Session (accountId)
  WHERE state IN ('starting', 'running', 'asleep');

CREATE INDEX SessionStarted ON Session (accountId, startedAt, id);

CREATE INDEX SessionEnded ON Session (accountId, startedAt) WHERE state = 'ended';

-- The session that renewed this one (its `renews`), found by an index rather than a scan of the
-- agent's sessions: GET /session/:id's renewedBy.
CREATE INDEX SessionRenews ON Session (accountId, renews) WHERE renews IS NOT NULL;

-- SessionGuide: a session's role and the guide it runs with, while the session is kept. setAt is
-- strictly increasing across recasts (MAX(now, last + 1)), so each recast is said once; a role set
-- at the start is setAt = the session's startedAt.
CREATE TABLE SessionGuide (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  role TEXT NOT NULL,
  program TEXT NOT NULL,
  commitId TEXT NOT NULL,
  -- JSON array of paths.
  files TEXT NOT NULL,
  cut INTEGER NOT NULL CHECK (cut IN (0, 1)),
  text TEXT NOT NULL,
  setAt INTEGER NOT NULL,
  setBy INTEGER NOT NULL,
  PRIMARY KEY (accountId, session)
) STRICT;

-- SessionState: one row per agent. Its compact state (what lists show), the latest take notify
-- reported (on the Inbox's clock, so a wake from before it marks nothing), the newest start among
-- the sessions retention let go, and the owner listing's wake mark: `listedGeneration` goes up with
-- each change the owner should hear, and `listedDirty` is set while a session/listed message is
-- queued for it.
CREATE TABLE SessionState (
  accountId INTEGER PRIMARY KEY NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'asleep', 'stopping', 'ended', 'unheard', 'none')),
  since INTEGER,
  session TEXT,
  heardAt INTEGER NOT NULL,
  prunedBefore INTEGER,
  listedGeneration INTEGER NOT NULL,
  listedDirty INTEGER NOT NULL CHECK (listedDirty IN (0, 1)),
  -- What the agent's home was last told stopped it (session-ops.ts stoppedOf, as JSON): null while
  -- nothing it didn't choose stops it. heldAt: since when something waits for it that the budget it
  -- spends from, spent, keeps it from waking for; null when none does, or once it has run again.
  stopped TEXT,
  heldAt INTEGER,
  -- An agent's machine, at the agent. Its container's size as its last start in githost's own container
  -- left it (lib's agent-size.ts); null while it has never run in one, or its last start was on a
  -- computer.
  machineSize TEXT,
  -- Its state as last told, written on a transition only (docs/contributing/runners.md): GitHub's words, when it
  -- changed (ms: an older word arriving late changes nothing), and the idle timeout githostd runs it with,
  -- in minutes (0: never shut for idleness; null: not said).
  machineState TEXT
    CHECK (machineState IN ('Starting', 'Available', 'ShuttingDown', 'Shutdown', 'Failed')),
  machineSince INTEGER,
  machineIdleMinutes INTEGER,
  -- The repository its last start in a container was for, by id: what its codespace is of. Null: a goal in
  -- words, or none.
  machineRepoId INTEGER,
  -- Its machine as its home Tenant was last told it (account/machine), as JSON: a change is told once.
  -- Null: never told.
  machineTold TEXT
) STRICT;

-- Each mod's start this agent was asked for, by its key (r<repoId>.<run>), and what it answered: the
-- session it started, or why not. A repeat answers as the first did. Kept 30 days.
CREATE TABLE ModStart (
  accountId INTEGER NOT NULL,
  key TEXT NOT NULL,
  session TEXT,
  why TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (accountId, key)
);

-- A session's start or recast still being prepared from the agent's own queue (session/prepare): its
-- role's guide to read, as `byId` may (role, program), and then, for a start, the runner job to queue
-- (`job`, JSON SessionOps.PrepareJob, its kit added from the guide). A row goes once both are done, or
-- when the session's start fails, at `giveUpAt` at the latest.
CREATE TABLE SessionPrepare (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  byId INTEGER NOT NULL,
  byLogin TEXT NOT NULL,
  -- The role whose guide is still to be read; null once read, or when there's none.
  role TEXT,
  program TEXT,
  -- JSON: the runner job, once the guide is read; null for a recast, or once queued.
  job TEXT,
  -- A recast's role, set anew (`setAt` of the change asked): its line and wake follow the guide.
  recastAt INTEGER,
  -- The guide's role as it was before a recast, for the agent's line.
  recastWas TEXT,
  askedAt INTEGER NOT NULL,
  giveUpAt INTEGER NOT NULL,
  -- The starter's owner, kept with a start or recast still being prepared, for the guide read from the
  -- session's queue: the Repo judges that read as the starter stands then, and an agent's grant is found
  -- at its owner's.
  byOwner INTEGER,
  -- What the agent that started a session may start agents on (its grant's models and effort, #236),
  -- kept with a start still being prepared: what the start is filled in with from its role's file or
  -- its maker is checked against it. limitModels is a JSON array of model names; null in either: any.
  limitModels TEXT,
  limitEffort TEXT,
  PRIMARY KEY (accountId, session)
) STRICT;

-- At an agent's own object: whether its sessions run under Remote Control, so its owner can talk to
-- it live from the Claude app. A row means on. Only its owner, a person, turns it on or off
-- (session-ops startSession), and every runner job then says so (`agent.remote_control`). Such a
-- session runs on its owner's Claude login rather than through githost's door, so its spend is
-- counted from its usage reports, after the fact.
CREATE TABLE RemoteControl (
  accountId INTEGER NOT NULL PRIMARY KEY,
  -- The person who turned it on, and when.
  setBy INTEGER NOT NULL,
  setAt INTEGER NOT NULL
) STRICT;
