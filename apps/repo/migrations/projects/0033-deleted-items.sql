-- The items whose issue was deleted in its repository (githost#551): out of `items`, so no view, count,
-- filter or chart finds one, and kept here to go back as they were if the issue is restored. `kept` is
-- the item's row, values and state changes as JSON (projects-sql.ts KeptItem); null when the issue was
-- no item here as it was deleted. Only a restore reads it, and a delete for good removes the row.
-- `deleted_at` is the repository's time of the delete: what it read before then brings nothing back.
CREATE TABLE deleted_items (
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  deleted_at INTEGER NOT NULL,
  kept TEXT,
  PRIMARY KEY (repo_id, number)
);
