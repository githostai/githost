-- Whether the agent may make and start agents (githost#530, access.md §4): one switch, on by default, in
-- place of its grant's `agents: "write"`. It applies to this agent alone: those it made keep theirs.
-- Who turns it on or off: AgentsOps.putMayStart.
ALTER TABLE AgentGrant ADD COLUMN mayStart INTEGER NOT NULL DEFAULT 1 CHECK (mayStart IN (0, 1));

-- Every agent keeps what it could do: on where its grant names agents: write, or where it has no grant
-- and is a person's (nothing limited it); off for an organization's agent with no grant (it covered
-- ORG_NO_GRANT, which never names agents) and for a grant without it. An organization's agent's chain
-- ends at the person who heads it, never at its owner (AgentsOps.isOrgAgent). With no tree row it
-- counts as an organization's, as isOrgAgent has it: off.
UPDATE AgentGrant SET mayStart = CASE
  WHEN limits IS NOT NULL THEN
    CASE WHEN json_extract(limits, '$.scopes.agents') = 'write' THEN 1 ELSE 0 END
  WHEN EXISTS (
    SELECT 1 FROM Account a JOIN AgentTree t ON t.accountId = a.accountId
    WHERE a.accountId = AgentGrant.accountId AND a.type = 'Bot'
      AND json_extract(t.chain, '$[#-1]') = a.ownerId
  ) THEN 1
  ELSE 0
END;

-- `agents` leaves the grant, and a person's choice of one (#105), which bounded it.
UPDATE AgentGrant SET limits = json_remove(limits, '$.scopes.agents')
  WHERE limits IS NOT NULL AND json_extract(limits, '$.scopes.agents') IS NOT NULL;
UPDATE AgentGrant SET chosen = json_remove(chosen, '$.grant.scopes.agents')
  WHERE chosen IS NOT NULL AND json_extract(chosen, '$.grant.scopes.agents') IS NOT NULL;
