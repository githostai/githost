-- What stops every agent from starting on a self-hosted runner, as githostd last reported it
-- (packages/lib/src/cannot-start.ts). Null: nothing it knows of, or it hasn't said.
ALTER TABLE runner ADD COLUMN cannot_start TEXT;
