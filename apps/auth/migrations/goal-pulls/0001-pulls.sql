-- What whoever set the goal did on the agent's own pull requests since (goal.ts OnPull, a JSON array, the newest few):
-- they merged one, or asked for changes there. What they did last on the one that shows the goal done is their answer
-- (githost#1038). NULL for none.
ALTER TABLE Goal ADD COLUMN pulls TEXT;
