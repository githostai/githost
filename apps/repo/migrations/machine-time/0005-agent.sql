-- An agent's running machine, for what its page says it has used so far.
CREATE INDEX machines_agent ON machines (agent_id) WHERE agent_id > 0;
