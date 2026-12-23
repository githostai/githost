-- The waiting-start aspect of the Account Domain (src/waiting-start/, githost#870): a message, an assignment
-- or somebody pressing Start asked for an agent's start, and there was nowhere for the agent to run. Each waits here
-- until there is.
--
-- At the owner of the agent: what waits, tried again when a way to run arrives. At most three rows an agent, the
-- newest message, the newest assignment and the newest start by hand, so an assignment taken back leaves the message waiting.
CREATE TABLE WaitingStart (
  agentId INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('asked-start', 'assign-start', 'message-start')),
  -- The start's own key (@githost/lib/inbound), so ending one that was replaced meanwhile ends nothing.
  key TEXT NOT NULL,
  -- What asked, whole (JSON), as the githost-mod-start queue brings it: trying it again is sending it again.
  start TEXT NOT NULL,
  -- When it was written or assigned.
  at INTEGER NOT NULL,
  PRIMARY KEY (agentId, kind)
) STRICT, WITHOUT ROWID;

-- At the agent: that something of its own waits at its owner, so its page says so with no call, and a stop knows
-- there's a wait to end.
CREATE TABLE WaitsToStart (
  kind TEXT PRIMARY KEY NOT NULL CHECK (kind IN ('asked-start', 'assign-start', 'message-start')),
  key TEXT NOT NULL,
  at INTEGER NOT NULL,
  -- What a start by hand asked (JSON, WaitingStart.Asked): its goal, role, first message and the rest. It stays
  -- here, at the agent, and its owner has only who asked, when, and the issue it's for. NULL for the others.
  asked TEXT
) STRICT, WITHOUT ROWID;
