-- Session's partial indexes say which sessions are live, open or ended by when one stopped or ended
-- (#373). Their conditions named `state` before, which every move sets, so a move between running and
-- asleep rewrote two index rows besides its own. `stoppingAt` and `endedAt` change only when a session
-- stops or ends, so a move that does neither now writes its row alone.
--
-- Live: neither stopping nor ended. Open: not ended. A session's `endedAt` is set as it ends and never
-- otherwise; its `stoppingAt` as it starts stopping, and cleared when a renewal that didn't start puts it
-- back. Rows that don't say so are made to first, so each index holds what it held.
UPDATE Session SET endedAt = since WHERE state = 'ended' AND endedAt IS NULL;
UPDATE Session SET endedAt = NULL WHERE state <> 'ended' AND endedAt IS NOT NULL;
UPDATE Session SET stoppingAt = since WHERE state = 'stopping' AND stoppingAt IS NULL;
UPDATE Session SET stoppingAt = NULL
  WHERE state IN ('starting', 'running', 'asleep') AND stoppingAt IS NOT NULL;

DROP INDEX SessionOneLive;
CREATE UNIQUE INDEX SessionOneLive ON Session (accountId)
  WHERE endedAt IS NULL AND stoppingAt IS NULL;

DROP INDEX SessionOpen;
CREATE INDEX SessionOpen ON Session (accountId, startedAt, id) WHERE endedAt IS NULL;

DROP INDEX SessionEndedAt;
CREATE INDEX SessionEndedAt ON Session (accountId, endedAt) WHERE endedAt IS NOT NULL;

DROP INDEX SessionEnded;
CREATE INDEX SessionEnded ON Session (accountId, startedAt) WHERE endedAt IS NOT NULL;
