-- A chart may have Time along its X axis (GitHub's historical charts) in a field's place: it has no
-- layout and no grouping, since it's always the items by state, and keeps the range it covers, with a
-- custom one's two moments (either one null for everything on that side, but not both: that's 'max'). What's summed and the filter
-- mean the same for both: a number field of each item as it is now, and which items count. The charts
-- already there stay as they are. Nothing references this table, and it has no trigger or index.
CREATE TABLE charts_before AS
  SELECT number, name, layout, x_field, group_field, sum_field, filter, created_at, updated_at FROM charts;
DROP TABLE charts;
CREATE TABLE charts (
  number INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  layout TEXT CHECK (layout IN ('bar', 'column', 'stacked_bar', 'stacked_column', 'line')),
  x_field INTEGER,
  group_field INTEGER,
  time_range TEXT CHECK (time_range IN ('2w', '1m', '3m', 'max', 'custom')),
  time_from INTEGER,
  time_to INTEGER,
  sum_field INTEGER,
  filter TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- A field and a layout, or a range: never some of each.
  CHECK (
    (x_field IS NOT NULL AND layout IS NOT NULL
      AND time_range IS NULL AND time_from IS NULL AND time_to IS NULL)
    OR
    (x_field IS NULL AND layout IS NULL AND group_field IS NULL AND time_range IS NOT NULL
      AND (time_range = 'custom') = (time_from IS NOT NULL OR time_to IS NOT NULL)
      AND (time_from IS NULL OR time_to IS NULL OR time_from <= time_to))
  )
);
INSERT INTO charts (number, name, layout, x_field, group_field, sum_field, filter, created_at, updated_at)
  SELECT number, name, layout, x_field, group_field, sum_field, filter, created_at, updated_at FROM charts_before;
DROP TABLE charts_before;
