-- A multi-select field's value: kind 'options', whose text is a JSON list of option ids. SQLite can't
-- change a CHECK in place, so the table is made again with every row it had, each under the rowid it
-- had: open_fields.stale_after is one, part way through a clear. Dropping the table drops its index
-- and its three triggers, which are made again as they were, after the rows are back, so none fires.
CREATE TABLE kept_values AS
  SELECT rowid AS id, item_id, field_id, kind, text, number, updated_at FROM item_values;

DROP TABLE item_values;

CREATE TABLE item_values (
  item_id INTEGER NOT NULL,
  field_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'number', 'date', 'option', 'options', 'iteration')),
  text TEXT,
  number REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, field_id)
);

INSERT INTO item_values (rowid, item_id, field_id, kind, text, number, updated_at)
  SELECT id, item_id, field_id, kind, text, number, updated_at FROM kept_values;

DROP TABLE kept_values;

CREATE INDEX item_values_field ON item_values (field_id);

-- A value set, changed or cleared: the item changes column. An archived item, one just deleted, a field
-- of another kind, or a row not filled yet has no row here, so nothing changes; the fill reads the
-- value as it then stands.
CREATE TRIGGER open_values_value_ai AFTER INSERT ON item_values
  WHEN new.kind IN ('option', 'iteration') BEGIN
  UPDATE open_values SET value = new.text
    WHERE field_id = new.field_id AND value = '' AND item_id = new.item_id
      AND position = (SELECT position FROM items WHERE item_id = new.item_id);
END;

CREATE TRIGGER open_values_value_au AFTER UPDATE OF text ON item_values
  WHEN new.kind IN ('option', 'iteration') AND old.text != new.text BEGIN
  UPDATE open_values SET value = new.text
    WHERE field_id = new.field_id AND value = old.text AND item_id = new.item_id
      AND position = (SELECT position FROM items WHERE item_id = new.item_id);
END;

CREATE TRIGGER open_values_value_ad AFTER DELETE ON item_values
  WHEN old.kind IN ('option', 'iteration') BEGIN
  UPDATE open_values SET value = ''
    WHERE field_id = old.field_id AND value = old.text AND item_id = old.item_id
      AND position = (SELECT position FROM items WHERE item_id = old.item_id);
END;

-- The multi-select fields one of whose options was removed: the values naming it are being rewritten
-- without it, a page an alarm, up to that rowid of item_values, and reads leave it out meanwhile. Not in
-- open_fields, whose every field has its columns kept in open_values: these have none.
CREATE TABLE stale_options (
  field_id INTEGER PRIMARY KEY,
  after INTEGER NOT NULL
);
