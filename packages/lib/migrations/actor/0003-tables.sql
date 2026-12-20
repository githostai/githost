-- A Domain's actor queue (src/queue, the owner's backend-actor): work that must be ordered or
-- scheduled, drained by the alarm alone, one message at a time. Append, claim and ack: nothing
-- else reads it. A message whose receiver threw stays at the head, held until heldUntil, and
-- nothing behind it runs. One row per (type, payload) waiting, not one per trigger. The table
-- is its key, so a message is two rows written in and two out: the table's and
-- actor_queue_due's. attempts is written only on failure, and actor_queue_held has entries only
-- for a message that failed. A claim is in memory, so there's no claim column.
CREATE TABLE actor_queue (
  type TEXT NOT NULL,
  payload TEXT NOT NULL,
  -- Enqueue order, for messages due at the same time; kept when a trigger joins a waiting message.
  messageId INTEGER NOT NULL,
  priority INTEGER NOT NULL,
  scheduled INTEGER NOT NULL,
  -- A later time also asked for (enqueue): the message runs again then if it ran before it.
  latest INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  heldUntil INTEGER,
  lane TEXT GENERATED ALWAYS AS (substr(type, 1, instr(type, '/') - 1)) VIRTUAL,
  PRIMARY KEY (type, payload)
) STRICT, WITHOUT ROWID;

CREATE INDEX actor_queue_due ON actor_queue (priority, scheduled, messageId);

CREATE INDEX actor_queue_held ON actor_queue (lane, heldUntil) WHERE heldUntil IS NOT NULL;
