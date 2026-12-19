-- The pushhooks aspect, version 12: pushhooks/comment-file wrote a hook's comment into an issue file,
-- and nothing receives it now that issues aren't files. A queued one would be held and logged for good
-- (@githost/lib queue.ts, a type the code doesn't know), so the few a deploy finds go: their comments
-- have no file to be written in.
DELETE FROM actor_queue WHERE type = 'pushhooks/comment-file';
