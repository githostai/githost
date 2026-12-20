-- Which account a code for adding a computer belongs to (src/join/): a computer knows only the code, and
-- something has to say whose object to ask. It decides nothing. Inserted only, never replaced, and gone once
-- a computer answers, its page says no, or it runs out (the sweep cron).
CREATE TABLE computer_joins (
  -- SHA-256, hex.
  code_hash TEXT PRIMARY KEY NOT NULL,
  account_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX computer_joins_expiry ON computer_joins (expires_at);
