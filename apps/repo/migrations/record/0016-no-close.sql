-- The record aspect, version 16: record/close closed the issue files a merge named, and nothing
-- receives it now that issues aren't files. A queued one would be held and logged for good
-- (@githost/lib queue.ts, a type the code doesn't know), so any a deploy finds goes.
DELETE FROM actor_queue WHERE type = 'record/close';
