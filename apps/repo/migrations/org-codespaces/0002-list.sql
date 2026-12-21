-- Org codespaces, version 2: the codespaces people have on the organization's repositories, and
-- those given any of its secrets (githost/program#474). Its owners see the ones `seen` marks. Each one's own record is at its person's Account, which tells this copy of every change: what an owner may
-- know, and never its name, its branch or a way in.
CREATE TABLE org_codespaces (
  -- What its owners call it, `codespace-<id>`: never given again.
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  -- Its id in its person's Account.
  codespace_id TEXT NOT NULL,
  -- The organization's repository it's on; null for one elsewhere that was given a secret of its.
  repo_id INTEGER,
  size TEXT NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN ('Queued', 'Starting', 'Available', 'ShuttingDown', 'Shutdown', 'Failed')
  ),
  -- Since when it's been in that state: for one asleep, when it went to sleep.
  state_at INTEGER NOT NULL,
  made_at INTEGER NOT NULL,
  -- When it last came up, GitHub's last_used_at.
  used_at INTEGER NOT NULL,
  -- What git said of its clone when it last looked, at looked_at; null: nobody has.
  ahead INTEGER,
  uncommitted INTEGER CHECK (uncommitted IN (0, 1)),
  looked_at INTEGER,
  -- The names of the organization's secrets it was given, as JSON.
  secrets TEXT NOT NULL CHECK (json_type(secrets) = 'array'),
  -- The Account's count of its changes: an older word never replaces a newer one.
  seq INTEGER NOT NULL,
  -- Whether its owners see it: it's on a private or internal repository here, or has one of their secrets.
  -- One on a public repository is kept unseen, so it's on the list as soon as the repository is private.
  seen INTEGER NOT NULL CHECK (seen IN (0, 1)),
  UNIQUE (account_id, codespace_id),
  CHECK ((looked_at IS NULL) = (uncommitted IS NULL)),
  CHECK ((looked_at IS NULL) = (ahead IS NULL))
) STRICT;
-- The list, last used first: all of them, and one person's.
CREATE INDEX org_codespaces_used ON org_codespaces (used_at, id) WHERE seen = 1;
CREATE INDEX org_codespaces_person ON org_codespaces (account_id, used_at, id) WHERE seen = 1;
CREATE INDEX org_codespaces_repo ON org_codespaces (repo_id) WHERE repo_id IS NOT NULL;

-- How many are seen, kept as they come and go: the list's total_count.
CREATE TABLE org_codespaces_count (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  n INTEGER NOT NULL
) STRICT;
INSERT INTO org_codespaces_count (one, n) VALUES (1, 0);
CREATE TRIGGER org_codespaces_count_ai AFTER INSERT ON org_codespaces WHEN new.seen = 1 BEGIN
  UPDATE org_codespaces_count SET n = n + 1;
END;
CREATE TRIGGER org_codespaces_count_ad AFTER DELETE ON org_codespaces WHEN old.seen = 1 BEGIN
  UPDATE org_codespaces_count SET n = n - 1;
END;
CREATE TRIGGER org_codespaces_count_au AFTER UPDATE OF seen ON org_codespaces WHEN old.seen <> new.seen BEGIN
  UPDATE org_codespaces_count SET n = n + new.seen - old.seen;
END;

-- Which codespaces' Accounts are to ask the rule again (GET /codespaces/use), since something it rests on
-- changed: one person's, one repository's, or everyone's (id 0). `after` is the last one told, and `mark`
-- moves with each change, which starts it again. The change's own transaction queues the telling
-- (org-codespaces-actor.ts).
CREATE TABLE org_codespaces_due (
  what TEXT NOT NULL CHECK (what IN ('person', 'repo', 'all')),
  id INTEGER NOT NULL,
  after INTEGER NOT NULL DEFAULT 0,
  mark INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (what, id)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER org_codespaces_due_member AFTER DELETE ON members
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE account_id = old.account_id AND seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('person', old.account_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
-- An owner made a member may have had a repository only as an owner.
CREATE TRIGGER org_codespaces_due_owner AFTER UPDATE OF role ON members
WHEN old.role <> new.role AND EXISTS (SELECT 1 FROM org_codespaces WHERE account_id = new.account_id AND seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('person', new.account_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_access AFTER DELETE ON access
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE account_id = old.account_id AND seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('person', old.account_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_team_member AFTER DELETE ON team_members
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE account_id = old.account_id AND seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('person', old.account_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_chosen AFTER INSERT ON codespaces_users
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE account_id = new.account_id AND seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('person', new.account_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_unchosen AFTER DELETE ON codespaces_users
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE account_id = old.account_id AND seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('person', old.account_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_team AFTER DELETE ON team_grants
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE repo_id = old.repo_id) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('repo', old.repo_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_base AFTER UPDATE OF role ON base
WHEN new.role IS NULL AND EXISTS (SELECT 1 FROM org_codespaces WHERE seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('all', 0)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_first AFTER INSERT ON codespaces_access
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('all', 0)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_setting AFTER UPDATE ON codespaces_access
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE seen = 1) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('all', 0)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_repo AFTER DELETE ON repos
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE repo_id = old.repo_id) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('repo', old.repo_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
CREATE TRIGGER org_codespaces_due_visibility AFTER UPDATE OF visibility ON repos
WHEN old.visibility <> new.visibility
  AND EXISTS (SELECT 1 FROM org_codespaces WHERE repo_id = new.repo_id) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('repo', new.repo_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
-- A codespace can be told of before its repository is known here.
CREATE TRIGGER org_codespaces_due_arrived AFTER INSERT ON repos
WHEN EXISTS (SELECT 1 FROM org_codespaces WHERE repo_id = new.repo_id) BEGIN
  INSERT INTO org_codespaces_due (what, id) VALUES ('repo', new.repo_id)
    ON CONFLICT DO UPDATE SET after = 0, mark = mark + 1;
END;
