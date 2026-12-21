-- A computer's being back is told to the agents its going stopped (repo's link/back, POST /session/back),
-- each of which settles its maker's line, so the owner's own runner/back, which settled it only for the
-- computer's owners, goes. One still queued would be held and logged for good (@githost/lib queue.ts, a
-- type the code doesn't know), so it goes too. At worst its line goes unsettled.
DELETE FROM actor_queue WHERE type = 'runner/back';
