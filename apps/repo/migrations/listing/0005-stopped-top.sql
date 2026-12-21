-- The agent, or person, it was stopped with, by login (githost#428), as account/grant carries it: the
-- lists show those stopped together as one line. Null for a stop of its own.
ALTER TABLE agent_listing ADD COLUMN stopped_top TEXT;
