-- A Project's own tables (src/projects): the Project, its fields with their options and iterations,
-- its items with their content's facts, and their values. One object is one Project.
CREATE TABLE project (
  id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  owner_login TEXT NOT NULL,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('User', 'Organization')),
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  short_description TEXT,
  readme TEXT,
  public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1)),
  closed_at INTEGER,
  creator TEXT NOT NULL,
  base_role TEXT NOT NULL CHECK (base_role IN ('none', 'read', 'write', 'admin')),
  folder TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- A template Project (GitHub's markProjectV2AsTemplate): an organization's, offered to start new
  -- Projects from as copies. A copy is never one until someone marks it.
  template INTEGER NOT NULL DEFAULT 0 CHECK (template IN (0, 1)),
  -- A Project's counts of its items, kept on its row by these triggers: whatever adds, archives,
  -- restores or deletes an item changes them in the same statement, so nothing counts every item to
  -- know how many there are (projects-sql.ts countItems, countOpenItems).
  items_all INTEGER NOT NULL DEFAULT 0,
  items_open INTEGER NOT NULL DEFAULT 0,
  -- When the history began, for a Project that had items before it: before then, only when each item was
  -- added and when it last closed are known. And how far the seeding of that past from its items has got:
  -- the items up to states_after are in, and null is all of them (projects-sql.ts fillItemStates, a page
  -- an alarm, so waking a large Project writes nothing that grows with it).
  states_from INTEGER,
  states_after INTEGER
);

CREATE TABLE fields (
  field_id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  name_lc TEXT NOT NULL UNIQUE,
  data_type TEXT NOT NULL,
  position INTEGER NOT NULL,
  -- An iteration field's start day and length: {startDay, duration}.
  config TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TRIGGER open_fields_ai AFTER INSERT ON fields
  WHEN new.data_type IN ('SINGLE_SELECT', 'ITERATION') BEGIN
  INSERT INTO open_fields (field_id, state) VALUES (new.field_id, 'filling');
END;

CREATE TRIGGER open_fields_ad AFTER DELETE ON fields BEGIN
  INSERT INTO open_fields (field_id, state, stale_after) VALUES (old.field_id, 'clearing', 0)
    ON CONFLICT (field_id) DO UPDATE SET state = 'clearing', stale_after = 0;
END;

CREATE TABLE field_options (
  field_id INTEGER NOT NULL,
  option_id TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  description TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (field_id, option_id)
);

CREATE TABLE field_iterations (
  field_id INTEGER NOT NULL,
  iteration_id TEXT NOT NULL,
  title TEXT NOT NULL,
  start_date TEXT NOT NULL,
  duration INTEGER NOT NULL,
  PRIMARY KEY (field_id, iteration_id)
);

-- An iteration field's iterations by when they start, so the window a Project keeps while awake (the
-- active ones, the next upcoming, the last completed) is read in that order with a LIMIT, not by
-- reading every iteration the field ever had (projects-sql.ts keptIterationsOf).
CREATE INDEX field_iterations_start ON field_iterations (field_id, start_date, iteration_id);

-- An iteration field's iterations by title, case aside, so a filter naming an iteration by its title
-- finds one outside the window a Project keeps while awake with one point read
-- (projects-sql.ts fieldsTitled).
CREATE INDEX field_iterations_title ON field_iterations (field_id, title COLLATE NOCASE);

-- An item: an issue or pull request by repository and number, with its facts as last told, or a
-- draft, whose title, body and assignees are its own (`facts` holds either, as JSON).
CREATE TABLE items (
  item_id INTEGER PRIMARY KEY AUTOINCREMENT,
  content_type TEXT NOT NULL CHECK (content_type IN ('Issue', 'PullRequest', 'DraftIssue')),
  repo_id INTEGER,
  number INTEGER,
  facts TEXT NOT NULL,
  title TEXT NOT NULL,
  position REAL NOT NULL,
  archived_at INTEGER,
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK ((content_type = 'DraftIssue') = (repo_id IS NULL))
);

CREATE UNIQUE INDEX items_content ON items (repo_id, number) WHERE repo_id IS NOT NULL;

CREATE INDEX items_position ON items (position, item_id);

-- The archived items, the latest archived first (projects-sql.ts selectArchived, selectArchivedRepos):
-- the archive's page, its count and its repositories read only the archived rows, however many items
-- the Project holds. Items in its views stay on items_position.
CREATE INDEX items_archived ON items (archived_at DESC, item_id DESC) WHERE archived_at IS NOT NULL;

-- The repositories of a Project's archived items, one entry each in repository order, so which
-- repositories its archive holds is read one entry a repository (a skip down this index), not by
-- grouping every archived item (projects-sql.ts selectArchivedRepos).
CREATE INDEX items_archived_repo ON items (repo_id) WHERE archived_at IS NOT NULL AND repo_id IS NOT NULL;

-- A Project's open items in its order (position, then id), and only those: a view's page in the
-- Project's own order reads down this index a page at a time, and the wake's read of the open items
-- (projects-sql.ts readLiveItems) reads the open ones alone, however large the archive grows.
CREATE INDEX items_open ON items (position, item_id) WHERE archived_at IS NULL;

-- A Project's archived items in its order (position, then id), and only those: GET /items?archived
-- (REST's q=is:archived) pages down this index, as the open items page down items_open, however many
-- items are open.
CREATE INDEX items_archived_order ON items (position, item_id) WHERE archived_at IS NOT NULL;

CREATE TRIGGER items_count_ai AFTER INSERT ON items BEGIN
  UPDATE project SET items_all = items_all + 1, items_open = items_open + (new.archived_at IS NULL);
END;

CREATE TRIGGER items_count_ad AFTER DELETE ON items BEGIN
  UPDATE project SET items_all = items_all - 1, items_open = items_open - (old.archived_at IS NULL);
END;

CREATE TRIGGER items_count_au AFTER UPDATE OF archived_at ON items
  WHEN (old.archived_at IS NULL) IS NOT (new.archived_at IS NULL) BEGIN
  UPDATE project SET items_open = items_open + (new.archived_at IS NULL) - (old.archived_at IS NULL);
END;

-- An item comes, goes, is archived, is restored or moves. Each row is found by its whole key, from the
-- item's old place and its values, so no index by item is kept.
CREATE TRIGGER open_values_item_ai AFTER INSERT ON items WHEN new.archived_at IS NULL BEGIN
  INSERT INTO open_values (field_id, value, position, item_id)
    SELECT f.field_id, coalesce(v.text, ''), new.position, new.item_id
    FROM open_fields f LEFT JOIN item_values v ON v.item_id = new.item_id AND v.field_id = f.field_id
    WHERE f.state != 'clearing';
END;

CREATE TRIGGER open_values_item_ad AFTER DELETE ON items WHEN old.archived_at IS NULL BEGIN
  DELETE FROM open_values WHERE (field_id, value, position, item_id) IN (
    SELECT f.field_id, coalesce(v.text, ''), old.position, old.item_id
    FROM open_fields f LEFT JOIN item_values v ON v.item_id = old.item_id AND v.field_id = f.field_id
    WHERE f.state != 'clearing');
END;

CREATE TRIGGER open_values_item_archived AFTER UPDATE OF archived_at ON items
  WHEN old.archived_at IS NULL AND new.archived_at IS NOT NULL BEGIN
  DELETE FROM open_values WHERE (field_id, value, position, item_id) IN (
    SELECT f.field_id, coalesce(v.text, ''), old.position, old.item_id
    FROM open_fields f LEFT JOIN item_values v ON v.item_id = old.item_id AND v.field_id = f.field_id
    WHERE f.state != 'clearing');
END;

CREATE TRIGGER open_values_item_restored AFTER UPDATE OF archived_at ON items
  WHEN old.archived_at IS NOT NULL AND new.archived_at IS NULL BEGIN
  INSERT INTO open_values (field_id, value, position, item_id)
    SELECT f.field_id, coalesce(v.text, ''), new.position, new.item_id
    FROM open_fields f LEFT JOIN item_values v ON v.item_id = new.item_id AND v.field_id = f.field_id
    WHERE f.state != 'clearing';
END;

CREATE TRIGGER open_values_item_moved AFTER UPDATE OF position ON items
  WHEN new.archived_at IS NULL AND old.archived_at IS NULL AND old.position != new.position BEGIN
  UPDATE open_values SET position = new.position WHERE (field_id, value, position, item_id) IN (
    SELECT f.field_id, coalesce(v.text, ''), old.position, old.item_id
    FROM open_fields f LEFT JOIN item_values v ON v.item_id = old.item_id AND v.field_id = f.field_id
    WHERE f.state != 'clearing');
END;

CREATE TABLE item_values (
  item_id INTEGER NOT NULL,
  field_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'number', 'date', 'option', 'iteration')),
  text TEXT,
  number REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (item_id, field_id)
);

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

-- The last item id given out. An issue's item takes its id before the call that reads the issue and
-- records the membership in its Repo (project-items), so the Repo knows the item; every insert takes
-- its id here, so one added meanwhile can't take the same.
CREATE TABLE item_ids (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  last INTEGER NOT NULL
);

INSERT INTO item_ids (one, last) VALUES (1, 0);

-- A Project's views (GitHub's ProjectV2View): table, board or roadmap, each with its filter, the
-- fields it shows, its sort and its groupings (JSON of field ids, written only by projects-sql.ts).
-- `slice_by`, `field_sums`, `roadmap` and `columns` are githost's own (GitHub keeps them but its API
-- shows none): the field a view is sliced by, its field sums, a roadmap's date fields, zoom and
-- markers (roadmap-ux), and a board's advisory column limits and hidden columns (projects-ux).
-- A field deleted later is dropped from a view as it's read.
CREATE TABLE views (
  view_id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER NOT NULL UNIQUE,
  name TEXT NOT NULL,
  layout TEXT NOT NULL CHECK (layout IN ('table', 'board', 'roadmap')),
  filter TEXT,
  visible_fields TEXT NOT NULL DEFAULT '[]',
  sort_by TEXT NOT NULL DEFAULT '[]',
  group_by TEXT NOT NULL DEFAULT '[]',
  vertical_group_by TEXT NOT NULL DEFAULT '[]',
  slice_by INTEGER,
  field_sums TEXT,
  roadmap TEXT,
  columns TEXT,
  position REAL NOT NULL,
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX views_position ON views (position, view_id);

-- A Project's collaborators (GitHub's updateProjectV2Collaborators): a person's or an agent's own role
-- here, beside what their standing with the owner gives them. The higher of the two applies.
CREATE TABLE collaborators (
  account_id INTEGER PRIMARY KEY,
  login TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('User', 'Bot')),
  role TEXT NOT NULL CHECK (role IN ('read', 'write', 'admin')),
  updated_at INTEGER NOT NULL
);

-- A Project's insights charts (GitHub's Insights, current charts): each a field across the X axis,
-- optionally a field it's grouped (stacked) by, what's counted (items, or a number field's sum),
-- and a filter. Field ids are this Project's; a chart naming a deleted field falls back as it's read.
CREATE TABLE charts (
  number INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  layout TEXT NOT NULL CHECK (layout IN ('bar', 'column', 'stacked_bar', 'stacked_column', 'line')),
  x_field INTEGER NOT NULL,
  group_field INTEGER,
  sum_field INTEGER,
  filter TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Two more of a Project's workflows (GitHub's): auto-archive, one filter whose matches are archived,
-- checked at `next_at` by the object's alarm; and auto-add, each a repository and a filter whose
-- matching issues and pull requests are added as they're opened or change. The repository keeps that
-- this Project listens (project_listeners); the filter is kept and judged here. An item auto-added
-- is made by the person who last set its workflow.
CREATE TABLE auto_archive (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  filter TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  next_at INTEGER
);

-- Items someone restored while auto-archive was on: it leaves each alone until the filter no longer
-- matches it, so a restore isn't undone by the next look.
CREATE TABLE auto_archive_kept (
  item_id INTEGER PRIMARY KEY
);

CREATE TABLE auto_adds (
  number INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  owner TEXT NOT NULL,
  repo TEXT NOT NULL,
  filter TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  by_id INTEGER NOT NULL,
  by_login TEXT NOT NULL,
  by_type TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX auto_adds_by_repo ON auto_adds (repo_id);

-- Each open item's place in each column of each single-select and iteration field: what a board
-- grouped by the field pages down, a column at a time, reading only the page (projects-sql.ts). The
-- value is the option's or iteration's id, '' for an item with none. Derived from items and
-- item_values and kept by these triggers, so whatever writes those keeps this in the same statement.
CREATE TABLE open_values (
  field_id INTEGER NOT NULL,
  value TEXT NOT NULL,
  position REAL NOT NULL,
  item_id INTEGER NOT NULL,
  PRIMARY KEY (field_id, value, position, item_id)
) WITHOUT ROWID;

CREATE TRIGGER open_value_counts_ai AFTER INSERT ON open_values BEGIN
  INSERT INTO open_value_counts (field_id, value, n) VALUES (new.field_id, new.value, 1)
    ON CONFLICT (field_id, value) DO UPDATE SET n = n + 1;
END;

CREATE TRIGGER open_value_counts_ad AFTER DELETE ON open_values BEGIN
  UPDATE open_value_counts SET n = n - 1 WHERE field_id = old.field_id AND value = old.value;
END;

CREATE TRIGGER open_value_counts_au AFTER UPDATE OF value ON open_values
  WHEN old.value != new.value BEGIN
  UPDATE open_value_counts SET n = n - 1 WHERE field_id = old.field_id AND value = old.value;
  INSERT INTO open_value_counts (field_id, value, n) VALUES (new.field_id, new.value, 1)
    ON CONFLICT (field_id, value) DO UPDATE SET n = n + 1;
END;

-- How many open items each column holds.
CREATE TABLE open_value_counts (
  field_id INTEGER NOT NULL,
  value TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (field_id, value)
) WITHOUT ROWID;

-- The fields open_values holds. 'filling': a row may be missing, never wrong, and the items up to
-- `after` are in (fillOpenValues, a page an alarm). 'filled': every open item has its row.
-- 'clearing': the field (of any kind) is deleted, and its rows here and its item_values are going, a
-- page an alarm. `stale_after`, when set: an option or iteration was removed, and the values naming
-- it are going, a page an alarm, up to that rowid of item_values; reads skip them meanwhile.
CREATE TABLE open_fields (
  field_id INTEGER PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('filling', 'filled', 'clearing')),
  after INTEGER NOT NULL DEFAULT 0,
  stale_after INTEGER
);

CREATE INDEX open_fields_pending ON open_fields (field_id)
  WHERE state != 'filled' OR stale_after IS NOT NULL;

-- Each item's history as GitHub's burn-up counts it (Projects.ItemState): a row when it's added (`was`
-- null) and whenever its state changes, with the state it left, so the chart reads only the changes
-- in its range (projects-sql.ts selectStates) and walks back from what each item is now. Written by
-- projects-sql.ts insertItem, convertItem and setFacts; deleteItem drops an item's rows.
CREATE TABLE item_states (
  item_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('open', 'completed', 'not_planned', 'closed')),
  was TEXT CHECK (was IN ('open', 'completed', 'not_planned', 'closed')),
  PRIMARY KEY (item_id, at)
) WITHOUT ROWID;

-- The changes since a time, newest first: the burn-up's one read. It holds what the read answers (and
-- the key's item_id), so each change read is one index entry and no lookup.
CREATE INDEX item_states_at ON item_states (at DESC, state, was);

-- A Project's workflows (GitHub's ProjectV2Workflow): its built-in automations, one row per kind a
-- person has changed. A kind with no row runs as GitHub's default (projects.ts WORKFLOWS): "Item
-- closed" and "Pull request merged" on, setting Status to Done; the rest off. `option_id` is the
-- Status option it sets, by id, so a rename keeps it; null for the default's, by name.
-- `issue_auto_close` is GitHub's "Auto-close issue": an issue's Status set to `option_id` closes it.
CREATE TABLE workflows (
  kind TEXT PRIMARY KEY CHECK (kind IN ('item_added', 'item_reopened', 'item_closed', 'pull_request_merged', 'issue_auto_close')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  option_id TEXT,
  updated_at INTEGER NOT NULL
);
