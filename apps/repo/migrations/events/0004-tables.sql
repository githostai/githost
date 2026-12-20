-- The repository's events, in order: the outbox the ordered stream to the payer's Tenant reads,
-- and the source of webhook deliveries. Appended in the transaction of the write it records.
CREATE TABLE repo_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  actor_id INTEGER,
  actor_owner_id INTEGER,
  subject_kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  mentions TEXT,
  at INTEGER NOT NULL,
  -- The log is the one outbox (replication-ops.ts). Each row keeps, as of its write, the payer's Tenant
  -- and the repository's transfer generation (where its Tenant items go, so a page that straddles a
  -- transfer sends each side's to its own), and what the write means to each destination: the Tenant's
  -- items and each recipient's notification, worked out in the write's transaction as the item stood
  -- then, so the fan-out only sends them. One row, however many hear it.
  tenant_id INTEGER NOT NULL DEFAULT 0,
  epoch INTEGER NOT NULL DEFAULT 0,
  sends TEXT
);

-- The log past its window (90 days, GitHub's events API's; never before the fan-out has gone through
-- it): moved to R2 as immutable segments, a page each, and indexed here. Machinery rows (the stream's
-- puts) aren't kept in them.
CREATE TABLE event_segments (
  first_seq INTEGER PRIMARY KEY,
  last_seq INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  events INTEGER NOT NULL,
  key TEXT NOT NULL
);
