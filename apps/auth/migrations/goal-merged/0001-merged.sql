-- The agent's pull requests somebody else merged since its goal was last set (goal.ts Merged, a JSON array, the newest
-- few), so a goal it says is done after its person merged the work isn't put to them again; NULL for none.
ALTER TABLE Goal ADD COLUMN merged TEXT;
