-- The Projects each issue or pull request is an item of (ISSUES-DB.md, "The Repo keeps, per issue,
-- the Projects it's an item of"). A Project records its row when it adds the item, in the call that
-- reads the issue (POST /project-items/:n), and drops it when it deletes the item. A row whose
-- Project no longer has the item (a deleted Project) is dropped when a facts message finds it gone.
--
-- `pending` 1: a project-items/facts message for it is queued and not yet taken, so a burst of
-- changes queues one message per Project, which reads the issue as it is when it runs.
CREATE TABLE project_items (
  number INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  pending INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  -- The item's Status in its Project (its option's id and name), as the Project last told it: so an
  -- issue's `projectItems` answers gh's `fieldValueByName(name: "Status")` without opening each
  -- Project. Told when a write sets or clears it, and with each facts message's answer. A renamed
  -- option reaches it at the item's next change.
  status_option TEXT,
  status_name TEXT,
  PRIMARY KEY (number, project_id)
) WITHOUT ROWID;

-- The Projects that are a folder's board here (ISSUES-DB.md, "A folder's board is a Project"): the
-- Project keeps the link, and tells the folder's repository when it's made or ended, so the
-- path rule is judged here. A caller limited to some paths writes an issue only where its paths
-- cover the folder of every folder-Project the issue is an item of (project-items-gate.ts).
CREATE TABLE folder_projects (
  project_id INTEGER PRIMARY KEY,
  -- The folder, without slashes at either end: `projects/hooks`.
  path TEXT NOT NULL
);

-- The Projects that add issues and pull requests from here by themselves (GitHub's auto-add
-- workflow). Each is offered one that opens or changes and isn't its item yet; its own filter
-- decides. A waiting row: an offer is queued and not yet taken, so a burst is one offer a Project.
CREATE TABLE auto_add_projects (
  project_id INTEGER PRIMARY KEY
);

CREATE TABLE auto_add_waiting (
  number INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  PRIMARY KEY (number, project_id)
) WITHOUT ROWID;
