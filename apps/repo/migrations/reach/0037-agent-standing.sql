-- Whether an agent homed here may act, as auth says on its Account's stream (account/standing). What it may
-- do where is its roles' to say, never this row's: until githost#734 the row was its grant, a second list of
-- permissions and repositories, and one that allowed nothing was how its home knew it had been revoked.
CREATE TABLE agent_standing (
  account_id INTEGER PRIMARY KEY,
  -- Goes up with every change that takes something away (a token revoked, a stop, an end), so a seal minted
  -- before is refused (401 grant-stale).
  version INTEGER NOT NULL,
  -- 'live'; 'ended', revoked or retired; or 'denied', what auth last said of it couldn't be read or applied, so
  -- it's refused everything until something can be. An agent with no row is refused as a denied one is.
  state TEXT NOT NULL CHECK (state IN ('live', 'ended', 'denied')),
  -- Heard before its turn (ingest-ops.ts narrowAhead): what it takes away holds, and its turn, at the same
  -- version, applies it whole.
  early INTEGER NOT NULL DEFAULT 0 CHECK (early IN (0, 1)),
  -- Its stop: when, NULL while it isn't stopped, and the login of who stopped it last, kept once it begins
  -- again. Its seals carry their own; this is for what acts for it without one.
  stopped_at INTEGER,
  stopped_by TEXT,
  -- When this home last heard that it had ended, kept once it's restored: a key it was given before then
  -- isn't its again. NULL: never.
  ended_at INTEGER,
  -- When it last began again after a stop or an end, as this home heard it; NULL if it never was. What it set
  -- going before then stays off: a CI run it started earlier doesn't get its write access back.
  resumed_at INTEGER,
  -- When it was retired, as this home heard it, if it might still act until then; NULL if it wasn't retired,
  -- or was stopped or revoked first. The runs it set going before then finish.
  retired_at INTEGER
);

-- A grant that named no permission and no repository is what a revoked or retired agent had; one past its end
-- reached nothing either. One that isn't a grant (a mark that it couldn't be read, a damaged row) stays denied.
INSERT INTO agent_standing
  SELECT account_id, version,
    CASE
      WHEN limits IS NULL THEN 'live'
      WHEN NOT json_valid(limits) THEN 'denied'
      WHEN json_type(limits) <> 'object' OR json_type(limits, '$.scopes') IS NOT 'object'
        OR json_type(limits, '$.repos') IS NULL THEN 'denied'
      WHEN json_extract(limits, '$.expiresAt') <= unixepoch() * 1000 THEN 'ended'
      WHEN json_extract(limits, '$.repos') = '[]' AND json_extract(limits, '$.scopes') = '{}' THEN 'ended'
      ELSE 'live'
    END,
    in_turn IS NOT NULL, stopped_at, stopped_by, ended_at, resumed_at, retired_at
  FROM agent_grants;

-- A copy still under way to an agent just made carries what it gives, which it used to read from the grant:
-- the role that permits no more than the grant did, so one that wrote issues alone doesn't push.
UPDATE OR REPLACE actor_queue
  SET payload = json_set(payload,
    '$.role', (SELECT CASE
        WHEN json_extract(limits, '$.scopes.administration') = 'write' THEN 'admin'
        WHEN json_extract(limits, '$.scopes.contents') = 'write' THEN 'write'
        WHEN json_extract(limits, '$.scopes.issues') = 'write'
          AND json_extract(limits, '$.scopes.pull_requests') = 'write' THEN 'triage'
        ELSE 'read' END
      FROM agent_grants WHERE account_id = json_extract(payload, '$.agentId')),
    '$.repos', json((SELECT COALESCE(limits -> '$.repos', '[]')
      FROM agent_grants WHERE account_id = json_extract(payload, '$.agentId'))))
  WHERE type = 'reach/made-copy'
    AND EXISTS (SELECT 1 FROM agent_grants WHERE account_id = json_extract(payload, '$.agentId')
      AND json_valid(limits) AND json_type(limits) = 'object');

-- One whose grant hasn't arrived is queued again when what it's given does. One with no grant, or one that
-- can't be read, gives nothing: its owner gives it a role.
DELETE FROM actor_queue WHERE type = 'reach/made-copy' AND json_extract(payload, '$.role') IS NULL;

-- agent_grants itself goes in views 0019: a new Tenant runs every reach migration before views 0016, which
-- makes a trigger on it.

-- What another owner's agent's grant named, as last seen here: its roles say it.
ALTER TABLE made_agents DROP COLUMN repos;
