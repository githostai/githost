-- How many of an incident's agents are asleep, their sessions kept, so what they lacked brings them back;
-- the rest have ended, and someone starts them again. Moved with `agents`.
ALTER TABLE agent_incident ADD COLUMN asleep INTEGER NOT NULL DEFAULT 0 CHECK (asleep >= 0);

UPDATE agent_incident SET asleep = (
  SELECT count(*) FROM agent_listing l INDEXED BY agent_listing_incident
  WHERE l.incident_cause = agent_incident.cause AND l.incident_about = agent_incident.about
    AND l.stopped_at IS NULL AND l.revoked_at IS NULL AND l.run_state = 'asleep'
);
