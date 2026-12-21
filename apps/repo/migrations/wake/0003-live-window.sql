-- Which of the agent's windows takes its deliveries (githost#315): the newest live generation its
-- takes have carried. A take or channel with an older one is told it moved, and nothing is handed to it.
-- No row: no window has said one, and every take is answered.
CREATE TABLE live_window (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  gen INTEGER NOT NULL
) STRICT;
