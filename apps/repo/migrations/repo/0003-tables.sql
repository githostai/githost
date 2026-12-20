-- The repository: one row, written only by the repo aspect.
CREATE TABLE repo (
  repo_id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL,
  tenant_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  description TEXT,
  homepage TEXT,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'internal')),
  default_branch TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('live', 'deleted', 'deleting')),
  generation INTEGER NOT NULL,
  parent_id INTEGER,
  settings TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  pushed_at INTEGER,
  -- Every byte git pushes have stored here and not settled one by one, counted from 0: sent with the
  -- repository's facts, so its payer's Tenant adds what's new since the last count it heard.
  pushed_bytes INTEGER NOT NULL DEFAULT 0,
  -- A repository's wiki is a repository of its own (program#395, wiki/wiki.ts). In the wiki, wiki_of is
  -- its parent's id: who may read and write it is decided as for the parent (repo/can.ts). In the
  -- parent, wiki_id is its wiki's, once made: what it tells when its name, owner, visibility or state
  -- changes (wiki/sync).
  wiki_of INTEGER,
  wiki_id INTEGER,
  -- In a wiki, the parent's row version its last sync reflected: an older one, arriving late, is ignored.
  wiki_synced INTEGER
);

-- The audit log's entries for what this object decides about who can reach the repository
-- (@githost/lib/audit): whether it's public, whose it is, and whether it's there at all. A change made
-- with no act in force (audit/audit-acts.ts) fails.
CREATE TRIGGER audit_repo_visibility AFTER UPDATE OF visibility ON repo
WHEN old.visibility IS NOT new.visibility BEGIN
  INSERT INTO audit_entry VALUES ('visibility', NULL, NULL, 'repository', new.repo_id,
    json_object('visibility', old.visibility), json_object('visibility', new.visibility));
END;

CREATE TRIGGER audit_repo_owner AFTER UPDATE OF owner_id ON repo
WHEN old.owner_id IS NOT new.owner_id BEGIN
  INSERT INTO audit_entry VALUES ('owner', NULL, NULL, 'repository', new.repo_id,
    json_object('ownerId', old.owner_id), json_object('ownerId', new.owner_id));
END;

CREATE TRIGGER audit_repo_state AFTER UPDATE OF state ON repo
WHEN old.state IS NOT new.state BEGIN
  INSERT INTO audit_entry VALUES ('repository', NULL, NULL, 'repository', new.repo_id,
    json_object('state', old.state), json_object('state', new.state));
END;

-- The delete saga's job row (program notebooks/repo-domain-sagas.md): its presence is the tombstone's job.
-- Its window's parts (marked, drained, uncounted) run at the delete; its purge's (purge_drained,
-- unlisted, released, then the wipe) only once purged_at is set, by an admin's purge or at
-- restorable_until. A restore deletes the row.
CREATE TABLE repo_deletion (
  repo_id INTEGER PRIMARY KEY,
  started_at INTEGER NOT NULL,
  restorable_until INTEGER NOT NULL,
  by_id INTEGER,
  last_seq INTEGER NOT NULL,
  marked INTEGER NOT NULL DEFAULT 0,
  drained INTEGER NOT NULL DEFAULT 0,
  uncounted INTEGER NOT NULL DEFAULT 0,
  purged_at INTEGER,
  purged_by INTEGER,
  purge_drained INTEGER NOT NULL DEFAULT 0,
  unlisted INTEGER NOT NULL DEFAULT 0,
  released INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  -- The act each saga finishes, which goes with what it does elsewhere (JSON, an Audit.Cause).
  cause TEXT
);

-- The restore saga's job row: the payer's reservation (taken before the restore), the directory row
-- back to ready, then the reservation settled.
CREATE TABLE repo_restore (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  reservation_id TEXT NOT NULL,
  relisted INTEGER NOT NULL DEFAULT 0,
  settled INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  started_at INTEGER NOT NULL
);

-- The transfer saga's job row, when the payer changes: settles the old payer after the move.
CREATE TABLE repo_transfer (
  generation INTEGER PRIMARY KEY,
  from_id INTEGER NOT NULL,
  from_tenant INTEGER NOT NULL,
  to_id INTEGER NOT NULL,
  to_tenant INTEGER NOT NULL,
  reservation_id TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  uncounted INTEGER NOT NULL DEFAULT 0,
  relisted INTEGER NOT NULL DEFAULT 0,
  settled INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  started_at INTEGER NOT NULL,
  cause TEXT
);
