-- The name a person gave one of their computers on githost, in place of what it calls itself, which `name` goes on
-- holding (githost#928): another that turns up under either is then known for a second one. Null: they gave none.
ALTER TABLE MachineAnswer ADD COLUMN givenName TEXT;
