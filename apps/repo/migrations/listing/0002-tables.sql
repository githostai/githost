-- The owner's listing row (docs/contributing/agents.md#the-row-every-list-reads): one row per agent this
-- Tenant is home to, which the agents pages, GET /user/agents and GET /orgs/:org/agents read. Each
-- column is a copy of a fact that arrives here anyway: the agent's account stream (created, chain,
-- grant's stop, run, spend, retired) and this Tenant's own statuses. Written on change only.
--
-- path: the agent's chain of agents, root first, then itself, 16 hex digits per id: a subtree is one
-- range of the path index and the tree one read in path order, siblings in the order they were made.
-- Set from each agent's own chain fact (auth sends one to every agent a move reaches).
CREATE TABLE agent_listing (
  account_id INTEGER PRIMARY KEY,
  -- Its login's name part and display name (account/created, renamed, profile), and when it was made,
  -- so a page reads this row alone: null for one nothing here dates.
  login TEXT NOT NULL,
  name TEXT NOT NULL,
  created_at INTEGER,
  path TEXT NOT NULL,
  -- Its creator, from its chain (a person, or one of the owner's agents), and the person the chain
  -- starts from: an organization's agent whose person left the org is stopped (creatorLeft).
  creator_id INTEGER,
  head_id INTEGER,
  -- How many live agents it made here: kept on create, move and retire.
  created INTEGER NOT NULL DEFAULT 0 CHECK (created >= 0),
  revoked_at INTEGER,
  -- Its run as its compact state (account/run).
  run_state TEXT NOT NULL DEFAULT 'none',
  run_since INTEGER,
  run_session TEXT,
  goal TEXT,
  -- Its stop, if one stands (account/grant's stopped): when, whose login, why in their words.
  stopped_at INTEGER,
  stopped_by TEXT,
  stopped_why TEXT,
  -- Its spend (account/spend), micro-dollars. Updated in place, never indexed.
  spent INTEGER,
  budget INTEGER,
  allotted INTEGER,
  exhausted_at INTEGER,
  -- The model and effort chosen for it and the most it may choose (account/model): null where nobody
  -- chose. models_allowed is a JSON array of model ids. What's running is the session's to say.
  model TEXT,
  effort TEXT,
  models_allowed TEXT,
  effort_max TEXT,
  -- Its newest status here: its sentence, the issue it names, when.
  status_id INTEGER,
  status_text TEXT,
  status_repo TEXT,
  status_repo_id INTEGER,
  status_number INTEGER,
  status_path TEXT,
  status_at INTEGER,
  -- When its run, stop, spent budget, or readiness last changed: the changed order. Spend alone
  -- never moves it, so a spend tick touches no index.
  changed_at INTEGER NOT NULL,
  -- Suspended for a cause its owner can undo (a stop, a spent budget): what ready_for_you reads.
  ready INTEGER NOT NULL DEFAULT 0 CHECK (ready IN (0, 1)),
  -- What stopped agents that nobody chose, counted by cause (the wiki's What-the-main-pages-read, read 1).
  --
  -- Each agent's row keeps what stopped it, as its own Account said (account/run's stopped): the cause,
  -- the one thing that would put it right ('account:<id>' or 'runner:<id>'), since when, and until when.
  -- An agent someone also stopped or revoked keeps it, and isn't counted while that stands.
  incident_cause TEXT,
  incident_about TEXT,
  incident_since INTEGER,
  incident_until INTEGER,
  -- What the owner's agents spent, by quarter hour, over each subtree (the wiki's What-the-main-pages-read, read 2).
  --
  -- Each listing row keeps the last running total of the agent's own spending it heard (account/spend's
  -- own), and what it has heard since that a step hasn't yet added up.
  spend_own INTEGER,
  spend_pending INTEGER NOT NULL DEFAULT 0,
  -- What the owner's agents spent, as one row an agent (the wiki's What-the-main-pages-read, read 2): its listing row
  -- keeps the last nine UTC days of what it and everyone below it spent, by quarter hour, and their sum.
  -- The days end with spend_through; the spend step rolls a row forward as it adds to it, and rolls those
  -- it didn't add to once the day has turned. A row is read and written as one however many numbers it
  -- holds.
  spend_total INTEGER NOT NULL DEFAULT 0,
  spend_through INTEGER,
  spend_quarters TEXT,
  -- The agents by when each last spoke (GET /agents/listing?sort=status), and the same of those one
  -- agent made (&creator=): what a person reads to see what their agents say they're doing.
  --
  -- said_at: its newest status's time, or when it was made while it has none (0: not known here). It
  -- moves with the status alone, and changed_at doesn't, so a status writes the row and these two.
  said_at INTEGER NOT NULL DEFAULT 0,
  -- The goal each agent has (account/goal): what it is, where it stands, who set it, when it last said
  -- it's done and when that was last called. goal_said is JSON, read whole and never searched: the
  -- claim's evidence, and the last call's verdict, caller, reason and evidence, each held to a length
  -- where the fact is read (under 6 KB in all). Null: never told of one. goal_set_by is an account's id.
  goal_state TEXT,
  goal_sentence TEXT,
  goal_set_by INTEGER,
  goal_set_at INTEGER,
  claimed_at INTEGER,
  called_at INTEGER,
  goal_said TEXT,
  -- Each agent's machine on its owner's listing row (program#394: a codespace, in GitHub's terms), as its
  -- Account told it (account/machine): GET /user/codespaces and a repository's codespaces read these, and
  -- no agent or container is asked. Written as it changes, a start's size and repository and each
  -- transition githostd reports (docs/contributing/runners.md), never moving changed_at.
  --
  -- machine_size null: it has no machine (never ran in githost's container, or its last start was on a
  -- computer), and no codespace lists it.
  machine_size TEXT,
  -- Its state in GitHub's words, when that began (ms), and the idle timeout githostd runs it with, in
  -- minutes (0: never shut for idleness); null: not said.
  machine_state TEXT,
  machine_since INTEGER,
  machine_idle_minutes INTEGER,
  -- The repository its last start in a container was for, by id; null: a goal in words.
  machine_repo_id INTEGER,
  -- Whose Claude login it runs on (Remote Control): only they may open it. Answered only as whether the
  -- reader may. Null: nobody's.
  machine_login_of INTEGER
) STRICT;

CREATE INDEX agent_listing_path ON agent_listing (path);

CREATE INDEX agent_listing_changed ON agent_listing (changed_at, account_id);

CREATE INDEX agent_listing_ready ON agent_listing (changed_at, account_id) WHERE ready = 1;

CREATE INDEX agent_listing_login ON agent_listing (login COLLATE NOCASE);

CREATE INDEX agent_listing_incident ON agent_listing (incident_cause, incident_about, account_id)
  WHERE incident_cause IS NOT NULL AND stopped_at IS NULL AND revoked_at IS NULL;

CREATE INDEX agent_listing_spend_pending ON agent_listing (account_id) WHERE spend_pending > 0;

-- The leads: those at a depth that spent most over the nine days. A query repeats the condition and
-- length(path) as written here, or SQLite doesn't use it.
CREATE INDEX agent_listing_spend_lead ON agent_listing (length(path), spend_total) WHERE spend_total > 0;

-- Those still to roll forward once the day has turned.
CREATE INDEX agent_listing_spend_through ON agent_listing (spend_through) WHERE spend_total > 0;

CREATE INDEX agent_listing_said ON agent_listing (said_at, account_id) WHERE revoked_at IS NULL;

-- Only agents an agent made are in this one (agents' ids start at 2^30): a person's
-- are the whole list.
CREATE INDEX agent_listing_said_made ON agent_listing (creator_id, said_at, account_id)
  WHERE creator_id >= 1073741824 AND revoked_at IS NULL;

-- The newest calls, and the claims waiting on whoever set the goal.
CREATE INDEX agent_listing_called ON agent_listing (called_at, account_id)
  WHERE called_at IS NOT NULL AND revoked_at IS NULL;

CREATE INDEX agent_listing_claimed ON agent_listing (goal_set_by, claimed_at)
  WHERE goal_state = 'says_done' AND revoked_at IS NULL;

-- The machines, by agent id, and a repository's: each page one range. An index moves only as an agent
-- gains or loses a machine or starts one for another repository, never on a transition.
CREATE INDEX agent_listing_machine ON agent_listing (account_id) WHERE machine_size IS NOT NULL;

CREATE INDEX agent_listing_machine_repo ON agent_listing (machine_repo_id, account_id)
  WHERE machine_size IS NOT NULL;

-- Where filling in the agents this Tenant was already home to stands (listing-fill-ops.ts): those
-- with an id above `after` are still to come; null once all are in.
CREATE TABLE agent_listing_fill (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  after INTEGER
) STRICT;

INSERT INTO agent_listing_fill (id, after) VALUES (1, 0);
