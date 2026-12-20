-- The record's queued messages that nothing receives now that issues aren't files: record/close,
-- which closed the files a merge named, and record/events, which raised what a push did to them. A
-- queued one would be held and logged for good (@githost/lib queue.ts, a type the code doesn't know).
-- record/16 deletes record/close too, but an object can hold a record/16 from a history main doesn't
-- have, and skip it; an aspect of its own runs once on every object.
DELETE FROM actor_queue WHERE type IN ('record/close', 'record/events');
