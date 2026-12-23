-- The timers an agent set itself in Claude Code (src/timer/, githost#861), at its own object: they outlast the
-- process that holds them, which ends as the agent sleeps.
CREATE TABLE Timer (
  -- Claude Code's own id for it. One put back in a later process has another.
  id TEXT PRIMARY KEY,
  words TEXT NOT NULL,
  -- Its schedule, as Claude Code takes it, and in words ("Every hour").
  cron TEXT NOT NULL,
  every TEXT NOT NULL,
  repeats INTEGER NOT NULL,
  -- When it was first said to githost, and when it's next due, ms.
  setAt INTEGER NOT NULL,
  dueAt INTEGER NOT NULL,
  -- The Claude Code process that last listed it, and 1 until that one's session slept or ended.
  process TEXT NOT NULL,
  held INTEGER NOT NULL,
  -- 1 once githost has said the round at dueAt: a repeating one waits for its next.
  said INTEGER NOT NULL,
  -- 1 from githost's saying a round until a turn of the agent's is answered: meanwhile no other is said.
  waits INTEGER NOT NULL
) STRICT;
