-- The pushhooks aspect, version 19: what a start asked for, kept until auth answers, so an agent that
-- turns out to be at work already is told it (githost#568). JSON (PushHooksStart.Words); null once
-- answered, and for a start asked for before this. Bound: the starts of an hour still unanswered.
ALTER TABLE push_hook_starts ADD COLUMN words TEXT;
