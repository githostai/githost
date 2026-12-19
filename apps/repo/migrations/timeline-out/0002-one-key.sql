-- The outbox under one key, its order: a row goes in and out with one write each. Every row kept.
CREATE TABLE timeline_out_2 (
  seq INTEGER PRIMARY KEY,
  home_id INTEGER NOT NULL,
  -- A Timeline.Recorded, or {"heard": Timeline.Heard}, as JSON.
  body TEXT NOT NULL
);
INSERT INTO timeline_out_2 (seq, home_id, body) SELECT seq, home_id, body FROM timeline_out;
DROP TABLE timeline_out;
ALTER TABLE timeline_out_2 RENAME TO timeline_out;
-- timeline/send's mark goes: the outbox says what waits, and the queue keeps one message for it.
DROP TABLE timeline_state;
