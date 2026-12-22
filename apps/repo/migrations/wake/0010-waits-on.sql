-- For a wait on a person's codespace or computer (githost#200): what it shows as, and the person, whose
-- own message lets a codespace they stopped go on. Null for any other cause.
ALTER TABLE agent_waits ADD COLUMN machine TEXT;
ALTER TABLE agent_waits ADD COLUMN person_id INTEGER;
