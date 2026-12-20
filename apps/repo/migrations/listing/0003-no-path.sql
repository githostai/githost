-- Issues are never files, so an agent's newest status names one by its number alone.
ALTER TABLE agent_listing DROP COLUMN status_path;
