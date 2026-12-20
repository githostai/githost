-- The keys kept for one repository or account (src/keys). `tenant_id` is who answers for its agents: a
-- repository's payer, as Repo last said, and `generation` counts its transfers: a later one ends every use
-- here, and an earlier one is too late to say anything. `next` numbers keys and never goes back, so a removed key's id
-- is never another's.
CREATE TABLE keys_home (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  tenant_id INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  next INTEGER NOT NULL,
  -- The audit log's entries for a repository's keys (@githost/lib/audit): written by these triggers, so no
  -- key is saved, moved or removed, and no use given or taken away, without one. A change with no act in
  -- force (AuditSql.act) fails.
  --
  -- An entry says where the key may go, which version it's at and who pasted it when, so pasting another
  -- key under the same name shows. Never its box, nor what it's for, which is a person's own words.

  -- The first part of its keys' ids (`r12`), for an entry to name a key by the id it has everywhere.
  scope TEXT NOT NULL DEFAULT ''
);

-- `box` is the key sealed to the engine, bound to its id and to `place`'s hosts and headers (lib's
-- key-place.ts). Nothing here opens it. `about` is what it's for, as a person wrote it. `version` goes up with every change.
CREATE TABLE keys_saved (
  number INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  about TEXT NOT NULL,
  box TEXT NOT NULL,
  place TEXT NOT NULL,
  version INTEGER NOT NULL,
  saved_by INTEGER NOT NULL,
  saved_at INTEGER NOT NULL,
  changed_by INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  -- What a key looks like (lib's known-keys.ts Shape, as JSON), for the stand-in made in its place: noted as
  -- it's saved, since nothing here can open it again. '' on a key from before this was kept: one githost
  -- doesn't know.
  shape TEXT NOT NULL DEFAULT '',
  -- An answer to an agent's ask whose value looked like another service's key than where it goes, sent on by a
  -- person who said they were sure: the service it looked like, said in the key's "saved" audit entry, since it's
  -- the one time a person sent a key on despite a warning. Null for every other save. Only the save says it: a
  -- change after is a new choice.
  sent_despite TEXT,
  -- A key restored from a backup (program#364): the key id its box was sealed under, in the repository the
  -- backup was taken of, since a box opens only under the id it was bound to (lib's key-place.ts boxContext).
  -- Null for every key saved here. Only a restore writes it, and only as `r<the source repository>.<number>`;
  -- saving the value again seals it under this repository's own id and clears it.
  sealed_as TEXT,
  -- A key an agent saved (program projects/keys/notebooks/deploy-keys.md, "Can an agent save a key?"): `saver_home`
  -- is the agent's home, its owner's Tenant, which keeps its chain; null when a person saved it. Such a key is given
  -- only by its saver, only to agents below it. Once the saver retires it's given by whoever was above the saver, or a
  -- person who administers the repository (keys-ops.ts requireGiver).
  saver_home INTEGER
);

CREATE TRIGGER audit_keys_saved_ai AFTER INSERT ON keys_saved BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || new.number, NULL,
    json_patch(json_patch(json_patch(
      json_object('version', new.version, 'savedBy', new.saved_by, 'savedAt', new.saved_at,
        'where', json(new.place)),
      iif(new.sent_despite IS NULL, '{}', json_object('sentDespite', new.sent_despite))),
      -- A restored key's entry says where from.
      iif(new.sealed_as IS NULL, '{}', json_object('restoredFrom', new.sealed_as))),
      iif(new.saver_home IS NULL, '{}', json_object('saverHome', new.saver_home))) FROM keys_home;
  INSERT INTO audit_name SELECT 'key', scope || '.' || new.number, new.name, new.saved_at FROM keys_home;
END;

CREATE TRIGGER audit_keys_saved_au AFTER UPDATE ON keys_saved
WHEN old.box IS NOT new.box OR old.place IS NOT new.place OR old.saved_by IS NOT new.saved_by
  OR old.saver_home IS NOT new.saver_home BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || new.number,
    json_patch(
      json_object('version', old.version, 'savedBy', old.saved_by, 'savedAt', old.saved_at,
        'where', json(old.place)),
      iif(old.saver_home IS NULL, '{}', json_object('saverHome', old.saver_home))),
    json_patch(json_patch(
      json_object('version', new.version, 'savedBy', new.saved_by, 'savedAt', new.saved_at,
        'where', json(new.place)),
      iif(new.saver_home IS NULL, '{}', json_object('saverHome', new.saver_home))),
      -- A change's own override of the known-service check: every one is said, a save's or a change's.
      iif(new.sent_despite IS NULL, '{}', json_object('sentDespite', new.sent_despite))) FROM keys_home;
END;

CREATE TRIGGER audit_keys_saved_ad AFTER DELETE ON keys_saved BEGIN
  INSERT INTO audit_entry SELECT 'key', NULL, NULL, 'key', scope || '.' || old.number,
    json_patch(
      json_object('version', old.version, 'savedBy', old.saved_by, 'savedAt', old.saved_at,
        'where', json(old.place)),
      iif(old.saver_home IS NULL, '{}', json_object('saverHome', old.saver_home))), NULL FROM keys_home;
END;

-- Who may use a key. `from_id` is 0 when a person gave it, else the agent that passed it on, and is part
-- of which row it is: one agent can hold a key both ways, and losing one leaves the other. Nothing
-- passes a key on yet, so every from_id is 0 and every may_pass_on is 0.
CREATE TABLE keys_users (
  number INTEGER NOT NULL,
  agent_id INTEGER NOT NULL,
  from_id INTEGER NOT NULL,
  owner_id INTEGER NOT NULL,
  given_by INTEGER NOT NULL,
  given_at INTEGER NOT NULL,
  until INTEGER,
  may_pass_on INTEGER NOT NULL,
  PRIMARY KEY (number, agent_id, from_id)
) WITHOUT ROWID;

-- What one agent was given: each start of its container asks.
CREATE INDEX keys_users_agent ON keys_users (agent_id, number);

-- When it was given is part of what stands: a use given again after the agent was revoked works again,
-- though nothing else in it differs.
CREATE TRIGGER audit_keys_users_ai AFTER INSERT ON keys_users BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'account', new.agent_id, 'key', scope || '.' || new.number, NULL,
    json_object('from', nullif(new.from_id, 0), 'givenBy', new.given_by, 'givenAt', new.given_at,
      'until', new.until, 'mayPassOn', json(iif(new.may_pass_on, 'true', 'false'))) FROM keys_home;
END;

CREATE TRIGGER audit_keys_users_au AFTER UPDATE ON keys_users BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'account', new.agent_id, 'key', scope || '.' || new.number,
    json_object('from', nullif(old.from_id, 0), 'givenBy', old.given_by, 'givenAt', old.given_at,
      'until', old.until, 'mayPassOn', json(iif(old.may_pass_on, 'true', 'false'))),
    json_object('from', nullif(new.from_id, 0), 'givenBy', new.given_by, 'givenAt', new.given_at,
      'until', new.until, 'mayPassOn', json(iif(new.may_pass_on, 'true', 'false'))) FROM keys_home;
END;

CREATE TRIGGER audit_keys_users_ad AFTER DELETE ON keys_users BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'account', old.agent_id, 'key', scope || '.' || old.number,
    json_object('from', nullif(old.from_id, 0), 'givenBy', old.given_by, 'givenAt', old.given_at,
      'until', old.until, 'mayPassOn', json(iif(old.may_pass_on, 'true', 'false'))), NULL FROM keys_home;
END;

-- The CI jobs that may use this repository's keys (keys-ops.ts, jobs): Repo's ci/pump writes one as it starts a
-- job whose workflow names a saved key, and removes it when the job ends or is stopped. A use is answered only
-- while the row is here and `ends_at` is ahead, and only for a key the row names, so the next use after the
-- job ends fails. A fork's run never gets one.
CREATE TABLE keys_jobs (
  job_id INTEGER PRIMARY KEY,
  ends_at INTEGER NOT NULL
);

CREATE TABLE keys_job_keys (
  job_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  PRIMARY KEY (job_id, number)
) WITHOUT ROWID;

-- Sending the audit log's copies to the owner's Tenant (keys-audit.ts), a page each time the object's alarm
-- goes off: how many tries in a row have failed, which sets the wait before the next. A purge waits until
-- every copy has arrived.
CREATE TABLE keys_audit_send (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  failed INTEGER NOT NULL
);

-- An agent asking for a key it lacks (keys-ops.ts, ask): the name, where it would go, and why, in its own words.
-- A person answers by saving the key and giving the agent its use in one write (or giving one saved already),
-- or declines; either way the ask goes. One open ask an agent and name, at most MAX_ASKS here. A transfer ends
-- them all, as it ends every use: whoever has it now chose none of these agents.
CREATE TABLE keys_asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id INTEGER NOT NULL,
  -- The agent's owner, whose Tenant answers for it, as for a use.
  owner_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  -- KeyPlace.Place, as JSON.
  place TEXT NOT NULL,
  why TEXT NOT NULL,
  asked_at INTEGER NOT NULL,
  -- Who was told of an ask (program projects/keys/notebooks/key-asks.md): the people Repo delivered it to, as
  -- [{id, login}], so a give or a decline settles each one's line, and a repeat ask tells nobody again.
  told TEXT NOT NULL DEFAULT '[]',
  UNIQUE (agent_id, name)
);

-- A key given to this repository's workflows: a CI job of a trusted plan may use it, as an agent given it may.
-- A person gives it on purpose, as they give an agent its use; a key nobody gave to workflows reaches no job,
-- whatever a workflow names. One row a key, or none.
CREATE TABLE keys_workflows (
  number INTEGER PRIMARY KEY,
  given_by INTEGER NOT NULL,
  given_at INTEGER NOT NULL,
  until INTEGER
);

-- In the audit log as a key's use, given to the repository's workflows (`who` {kind: workflows, id: r12}).
CREATE TRIGGER audit_keys_workflows_ai AFTER INSERT ON keys_workflows BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'workflows', scope, 'key', scope || '.' || new.number, NULL,
    json_object('givenBy', new.given_by, 'givenAt', new.given_at, 'until', new.until) FROM keys_home;
END;

CREATE TRIGGER audit_keys_workflows_au AFTER UPDATE ON keys_workflows BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'workflows', scope, 'key', scope || '.' || new.number,
    json_object('givenBy', old.given_by, 'givenAt', old.given_at, 'until', old.until),
    json_object('givenBy', new.given_by, 'givenAt', new.given_at, 'until', new.until) FROM keys_home;
END;

CREATE TRIGGER audit_keys_workflows_ad AFTER DELETE ON keys_workflows BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'workflows', scope, 'key', scope || '.' || old.number,
    json_object('givenBy', old.given_by, 'givenAt', old.given_at, 'until', old.until), NULL FROM keys_home;
END;

-- A key given to this repository's mirror: githost's own push of the repository to GitHub (mirror/), run by
-- the engine through its key door, may use it. A person gives it on purpose, as they give an agent its use;
-- only this repository's own key, and only while the row stands. One row a key, or none. No `until`: it's
-- given until it's taken away, or the repository changes hands.
CREATE TABLE keys_mirror (
  number INTEGER PRIMARY KEY,
  given_by INTEGER NOT NULL,
  given_at INTEGER NOT NULL
);

-- In the audit log as a key's use, given to the repository's mirror (`who` {kind: mirror, id: r12}).
CREATE TRIGGER audit_keys_mirror_ai AFTER INSERT ON keys_mirror BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'mirror', scope, 'key', scope || '.' || new.number, NULL,
    json_object('givenBy', new.given_by, 'givenAt', new.given_at) FROM keys_home;
END;

CREATE TRIGGER audit_keys_mirror_au AFTER UPDATE ON keys_mirror BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'mirror', scope, 'key', scope || '.' || new.number,
    json_object('givenBy', old.given_by, 'givenAt', old.given_at),
    json_object('givenBy', new.given_by, 'givenAt', new.given_at) FROM keys_home;
END;

CREATE TRIGGER audit_keys_mirror_ad AFTER DELETE ON keys_mirror BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'mirror', scope, 'key', scope || '.' || old.number,
    json_object('givenBy', old.given_by, 'givenAt', old.given_at), NULL FROM keys_home;
END;

-- The record of use (keys-ops.ts, use and jobUse): each request an agent or a job asked to send with a key, the
-- refused as well, counted an hour a row by where it went and which call it was. Written with the answer, read
-- by people on the key's page (GET /keys/:number/uses). Rows older than KEEP_USED_MS go a few at a write; a
-- key's go with it, as the audit log keeps what happened to the key itself.
CREATE TABLE keys_used (
  number INTEGER NOT NULL,
  who_kind TEXT NOT NULL CHECK (who_kind IN ('agent', 'job', 'mirror')),
  who_id INTEGER NOT NULL,
  hour INTEGER NOT NULL,
  host TEXT NOT NULL,
  call TEXT NOT NULL,
  sent INTEGER NOT NULL,
  refused INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  why TEXT,
  PRIMARY KEY (number, who_kind, who_id, hour, host, call)
);

CREATE INDEX keys_used_hour ON keys_used (hour);

CREATE INDEX keys_used_recent ON keys_used (number, hour);

-- When a key was last sent with, by an agent, a CI job or the mirror: the latest hour anything was sent in. Not
-- partial on last_sent_at: every use changes that, which would write the index again each time. So hours in
-- which every request was refused are read past.
CREATE INDEX keys_used_kind ON keys_used (number, who_kind, hour);
