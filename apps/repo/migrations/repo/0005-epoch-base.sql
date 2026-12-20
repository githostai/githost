-- What the repository's streams add to its transfer generation for their epoch. A point-in-time recovery
-- raises it (repo/pitr-ops.ts), so what the recovered repository says replaces what was held of it.
ALTER TABLE repo ADD COLUMN epoch_base INTEGER NOT NULL DEFAULT 0;
