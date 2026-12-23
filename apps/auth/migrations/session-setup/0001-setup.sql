-- How the setup its repository asks for went on the session's machine (packages/lib/src/session-setup.ts), as
-- JSON, as its runner last said it. Null: nothing to say.
ALTER TABLE Session ADD COLUMN setup TEXT;
-- The failure of it the agent was last told of, so a machine that fails the same way again tells it nothing new.
ALTER TABLE Session ADD COLUMN setupTold TEXT;
