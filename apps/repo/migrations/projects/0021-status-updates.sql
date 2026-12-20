-- A Project's status updates (GitHub's ProjectV2StatusUpdate): where it stands, in its writer's words,
-- with the dates it's working to. Newest first by id, which is never given out twice.
CREATE TABLE status_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  status TEXT CHECK (status IN ('INACTIVE', 'ON_TRACK', 'AT_RISK', 'OFF_TRACK', 'COMPLETE')),
  start_date TEXT,
  target_date TEXT,
  body TEXT NOT NULL,
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
