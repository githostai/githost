-- What the person an agent answers to has in their Inbox of the steps nothing holds: one line an agent, about the
-- oldest step nobody has answered (src/question/permission-line-ops.ts). One row a person, until their Inbox has heard
-- that none is left. `ask` is the step's Permission, or null once there's none: what was asked stays on that row alone.
CREATE TABLE PermissionLine (
  person INTEGER PRIMARY KEY,
  -- When it came to stand so, and always later than what it said before: their Inbox keeps the latest.
  at INTEGER NOT NULL,
  ask TEXT,
  -- Whether the agent has done what it could without it.
  waits INTEGER NOT NULL,
  -- Whether their phone has rung since the line began.
  rung INTEGER NOT NULL,
  -- Whether their Inbox has heard how it stands.
  sent INTEGER NOT NULL
) STRICT;
