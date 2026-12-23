-- Whose the computer is that an agent's stop is about (account/run's `stopped.about.of`): a person's or an
-- organization's, by account id, so that whoever may open its page is led there. Null for a stop that isn't about
-- a computer, and for one told before this was said: the agent's next run fills it, so nothing is filled here.
ALTER TABLE agent_listing ADD COLUMN incident_of INTEGER;
