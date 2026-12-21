-- The pushhooks aspect, version 14: why a named agent's start was refused, kept apart from what the run
-- said (githost#680). The run's message says only "didn't start acme/fixer"; the reason can tell of the
-- agent's state, so it's shown only to a reader who could start that agent by hand.

-- The agent whose start the directory or its owner's home refused, as the hook named it, or NULL.
ALTER TABLE push_hook_runs ADD COLUMN refused_agent TEXT;
-- Why: "acme/fixer is stopped, …". NULL when nothing was refused.
ALTER TABLE push_hook_runs ADD COLUMN refused_why TEXT;

-- Runs kept before this held the reason and the hook's log in one message, with nothing to tell where
-- one ends. All of it after the agent's name moves to refused_why, so the reason goes only where it
-- may. That includes a reason about the push that named an agent ("a hook starts at most 10 agents
-- an hour here"): on these old rows it, and the log after it, go only to someone who could start that
-- agent. It errs on the private side, on purpose. "didn't start " is 13 characters; an agent's login
-- has a "/" and never a ":".
UPDATE push_hook_runs SET
  refused_agent = substr(message, 14, instr(substr(message, 14), ':') - 1),
  refused_why = substr(message, 14 + instr(substr(message, 14), ':') + 1),
  message = substr(message, 1, 13 + instr(substr(message, 14), ':') - 1)
WHERE message LIKE 'didn''t start %/%: %';
