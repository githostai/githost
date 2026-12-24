-- What others did on the agent's own pull requests since its goal was last set (goal.ts OnPull, a JSON array, the newest
-- few): somebody merged one, or asked for changes there. What the goal's person did last on the one that shows it done is
-- their answer (githost#1038). NULL for none.
ALTER TABLE Goal ADD COLUMN pulls TEXT;
