-- A field that was deleted, kept as it was until it's restored or its 90 days are over (githost#885). It's out of
-- `fields`, so nothing finds it there; its item_values and field_iterations stay where they are, under its id,
-- which no other field is given (AUTOINCREMENT), and its options are here, since every read of the fields reads
-- field_options whole. `deleted_by` is a Projects.ProjectPerson, as project.deleted_by is.
CREATE TABLE deleted_fields (
  field_id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  data_type TEXT NOT NULL,
  position INTEGER NOT NULL,
  config TEXT,
  options TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER NOT NULL,
  deleted_by TEXT NOT NULL
);

-- A field restored while its open_values are still going (0019's 'clearing') keeps that row: they go to the end,
-- and are then filled again (projects-sql.ts fillOpenValues).
DROP TRIGGER open_fields_ai;

CREATE TRIGGER open_fields_ai AFTER INSERT ON fields
  WHEN new.data_type IN ('SINGLE_SELECT', 'ITERATION') BEGIN
  INSERT INTO open_fields (field_id, state) VALUES (new.field_id, 'filling')
    ON CONFLICT (field_id) DO NOTHING;
END;
