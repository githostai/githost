-- A comment follows its lines through a push (githost/githost#849), found from where it was first written.
-- A line on the old side is on the base's text, so it keeps which base that was: the pull request's when the
-- comment was written, which a later change of base doesn't touch. NULL on the new side, and where no revision
-- says.
ALTER TABLE review_comments ADD COLUMN original_base_oid TEXT;

-- A reply is on the lines its thread's first comment was written on. It was stored with the line of the moment
-- and the head of the moment, which its hunk, the thread's, isn't of.
UPDATE review_comments SET original_commit_oid = o.original_commit_oid, original_line = o.original_line,
    original_start_line = o.original_start_line
  FROM review_comments AS o
  WHERE review_comments.in_reply_to IS NOT NULL AND o.comment_id = review_comments.root_id;

UPDATE review_comments SET original_base_oid = (
    SELECT r.base_oid FROM pull_revisions r
    WHERE r.head_oid = review_comments.original_commit_oid AND r.number = review_comments.number
    ORDER BY r.revision DESC LIMIT 1)
  WHERE side = 'LEFT' OR start_side = 'LEFT';

-- pulls/lines does what pulls/outdate did. One still queued, by itself or as a step of a group, becomes a
-- pulls/lines for each pull request it named: the code doesn't know its type any more.
INSERT OR IGNORE INTO actor_queue (type, payload, messageId, priority, scheduled)
  SELECT 'pulls/lines', json_object('type', 'pulls/lines', 'number', number, 'head', head_oid, 'base', base_oid, 'before', NULL, 'tries', 0), 0, 1, 0
  FROM pulls WHERE number IN (
    SELECT n.value FROM actor_queue q, json_each(q.payload, '$.numbers') n WHERE q.type = 'pulls/outdate'
    UNION
    SELECT n.value FROM actor_queue q, json_each(q.payload, '$.steps') s, json_each(s.value, '$.message.numbers') n
    WHERE q.type = 'queue/group' AND json_extract(s.value, '$.message.type') = 'pulls/outdate');
DELETE FROM actor_queue WHERE type = 'pulls/outdate';
-- A group of nothing else goes first: two of them, emptied, would be the same row.
DELETE FROM actor_queue WHERE type = 'queue/group' AND NOT EXISTS (
    SELECT 1 FROM json_each(actor_queue.payload, '$.steps')
    WHERE json_extract(value, '$.message.type') <> 'pulls/outdate');
UPDATE actor_queue SET payload = json_object('steps', json((
    SELECT json_group_array(json(value) ORDER BY key) FROM json_each(actor_queue.payload, '$.steps')
    WHERE json_extract(value, '$.message.type') <> 'pulls/outdate')))
  WHERE type = 'queue/group' AND EXISTS (
    SELECT 1 FROM json_each(actor_queue.payload, '$.steps')
    WHERE json_extract(value, '$.message.type') = 'pulls/outdate');
