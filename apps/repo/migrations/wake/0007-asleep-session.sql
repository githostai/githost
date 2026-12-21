-- The session githost last called asleep, and the runner it ran on (githost#229). A take, acknowledgment
-- or channel from it asks that runner's queue whether it's running again: woken, it's served and this
-- row goes; still asleep, stopping or ended, it's refused, so an orphan whose runner died acts on
-- nothing. One row at most: a newer session going asleep replaces it.
CREATE TABLE asleep_session (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  session TEXT NOT NULL,
  runner TEXT NOT NULL,
  at INTEGER NOT NULL
);
