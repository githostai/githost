-- When a walk finished (agents-left-ops.ts); null: it's running. A finished one is kept an hour, for an
-- agent whose making began before that and that the walk couldn't ask, since it wasn't made yet.
ALTER TABLE MemberLeft ADD COLUMN doneAt INTEGER;
ALTER TABLE OwnerDemoted ADD COLUMN doneAt INTEGER;
CREATE INDEX MemberLeftDone ON MemberLeft (doneAt) WHERE doneAt IS NOT NULL;
CREATE INDEX OwnerDemotedDone ON OwnerDemoted (doneAt) WHERE doneAt IS NOT NULL;
-- 1: the owners' notice of this leaving has read which agents it stops. One made after that isn't in it,
-- and is told of by itself.
ALTER TABLE MemberLeft ADD COLUMN told INTEGER NOT NULL DEFAULT 0;
