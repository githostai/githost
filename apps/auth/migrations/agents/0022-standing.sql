-- What an agent's own Account keeps of what it may do: a version, whether it may start agents, and on what
-- (githost#236, #530). Which repositories it works in, and as what, is its roles' to say at each one's
-- owner's (githost#734), where until now a grant here said it a second time.
CREATE TABLE AgentStanding (
  accountId INTEGER PRIMARY KEY NOT NULL,
  -- Goes up whenever something is taken from the agent (a token revoked, a stop, an end), so a seal minted
  -- before is refused.
  version INTEGER NOT NULL CHECK (version >= 0),
  mayStart INTEGER NOT NULL DEFAULT 1 CHECK (mayStart IN (0, 1)),
  -- The models it may start agents on, by exact name (JSON array), and the most effort; NULL: any.
  models TEXT,
  effort TEXT
) STRICT;

INSERT INTO AgentStanding (accountId, version, mayStart, models, effort)
  SELECT accountId, version, mayStart, NULLIF(limits -> '$.models', 'null'), limits ->> '$.effort' FROM AgentGrant;

DROP TABLE AgentGrant;

-- What the attempt that may have constructed a half-made agent asked for, so a retry that asks otherwise never
-- finishes it as its own.
ALTER TABLE OwnedAgent ADD COLUMN asking TEXT;
