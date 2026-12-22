-- What stops every agent from starting on a computer, as its RunnerQueue last told it
-- (packages/lib/src/cannot-start.ts). Null: nothing it knows of, or it hasn't said.
ALTER TABLE Runner ADD COLUMN cannotStart TEXT;
