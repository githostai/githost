-- Since when the agent of this session, its last on githost's own machine or in that codespace, has gone on somewhere
-- else (githost/githost#780): what it left in its folder there is saved, and a retire asks there too. Null otherwise.
ALTER TABLE Session ADD COLUMN leftAt INTEGER;
-- Those an agent left before now: its last on each such machine, unless that's where it was last.
UPDATE Session SET leftAt = (
  SELECT min(later.startedAt) FROM Session AS later
  WHERE later.accountId = Session.accountId AND later.startedAt > Session.startedAt
    AND later.runner NOT GLOB 'machine:*'
)
WHERE place IN ('githost', 'codespace') AND NOT EXISTS (
  SELECT 1 FROM Session AS there
  WHERE there.accountId = Session.accountId AND there.runner = Session.runner AND there.startedAt > Session.startedAt
);
CREATE INDEX SessionLeft ON Session (accountId) WHERE leftAt IS NOT NULL;
CREATE INDEX SessionSaving ON Session (accountId) WHERE retiredWork = 'later';
