-- While an agent's grant allows nothing (it was revoked or retired, or its grant couldn't be read), the last
-- one that allowed something: its JSON, 'null' for no grant. The grant that comes next takes from an
-- organization's agent only what this one named and it doesn't, so a restore keeps a role a person gave
-- beyond the list. Its first grant, where that allows nothing, stands for "none gave it anything". NULL: the grant held allows something, or it ended before this column was here.
ALTER TABLE agent_grants ADD COLUMN before_end TEXT;
