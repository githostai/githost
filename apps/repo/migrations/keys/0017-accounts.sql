-- A person's or an organization's saved keys (githost#757): the same tables serve `a<id>` as `r<id>`, and these
-- are what a key above one repository needs beside them. The tables from before stay as they are, so the version
-- before this one still writes them after a rollback: recordUses names all of keys_used's primary key.

-- An organization's key given to a repository: any agent that may write there has it while it works there. One row
-- a key and repository. Never leave by itself: each use asks again that the repository is still the
-- organization's, and that the agent may still write there. Empty for a person's keys and a repository's.
CREATE TABLE keys_repos (
  number INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  given_by INTEGER NOT NULL,
  given_at INTEGER NOT NULL,
  until INTEGER,
  PRIMARY KEY (number, repo_id)
) WITHOUT ROWID;

-- What an agent starting in a repository has through it.
CREATE INDEX keys_repos_repo ON keys_repos (repo_id, number);

-- In the audit log as a key's use, given to a repository (`who` {kind: repository, id}).
CREATE TRIGGER audit_keys_repos_ai AFTER INSERT ON keys_repos BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'repository', new.repo_id, 'key', scope || '.' || new.number, NULL,
    json_object('givenBy', new.given_by, 'givenAt', new.given_at, 'until', new.until) FROM keys_home;
END;

CREATE TRIGGER audit_keys_repos_au AFTER UPDATE ON keys_repos BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'repository', new.repo_id, 'key', scope || '.' || new.number,
    json_object('givenBy', old.given_by, 'givenAt', old.given_at, 'until', old.until),
    json_object('givenBy', new.given_by, 'givenAt', new.given_at, 'until', new.until) FROM keys_home;
END;

CREATE TRIGGER audit_keys_repos_ad AFTER DELETE ON keys_repos BEGIN
  INSERT INTO audit_entry SELECT 'key-use', 'repository', old.repo_id, 'key', scope || '.' || old.number,
    json_object('givenBy', old.given_by, 'givenAt', old.given_at, 'until', old.until), NULL FROM keys_home;
END;

-- What an agent passed on, so taking its use away finds those alone and not everybody the key was given to.
CREATE INDEX keys_users_passed ON keys_users (number, from_id) WHERE from_id <> 0;

-- Uses that end by themselves, for the list to count those that have: a key whose agents all ran out of time is one
-- nobody has.
CREATE INDEX keys_users_until ON keys_users (until, number) WHERE until IS NOT NULL;

-- Which repository an agent was working in as it used a key, for each hour it did: beside keys_used's rows of the
-- same key, agent and hour. Written once for each, so a busy key's later requests in the hour write nothing here.
-- No row: it was working in none. A repository's own keys have none either, since the key says which it is.
-- Rows go as keys_used's do, a few at a write once they're older than KEEP_USED_MS.
CREATE TABLE keys_used_in (
  number INTEGER NOT NULL,
  agent_id INTEGER NOT NULL,
  hour INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  first_at INTEGER NOT NULL,
  PRIMARY KEY (number, agent_id, hour, repo_id)
) WITHOUT ROWID;

CREATE INDEX keys_used_in_hour ON keys_used_in (hour);

-- Uses whose agent's home hasn't heard how they stand now. The home keeps each key's name beside the agent, which
-- is how a page says an agent uses a nearer key of the same name (reach 0038 agent_key_names). Any change to a use
-- marks it, and the object's alarm sends what stands then, again until it arrives. `marks` goes up with each
-- change, so one made while a send is on its way isn't taken as sent.
CREATE TABLE keys_homes_out (
  owner_id INTEGER NOT NULL,
  agent_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  marks INTEGER NOT NULL,
  PRIMARY KEY (owner_id, agent_id, number)
) WITHOUT ROWID;

CREATE TRIGGER keys_homes_out_ai AFTER INSERT ON keys_users BEGIN
  INSERT INTO keys_homes_out (owner_id, agent_id, number, marks) VALUES (new.owner_id, new.agent_id, new.number, 1)
    ON CONFLICT (owner_id, agent_id, number) DO UPDATE SET marks = marks + 1;
END;

CREATE TRIGGER keys_homes_out_au AFTER UPDATE ON keys_users BEGIN
  INSERT INTO keys_homes_out (owner_id, agent_id, number, marks) VALUES (new.owner_id, new.agent_id, new.number, 1)
    ON CONFLICT (owner_id, agent_id, number) DO UPDATE SET marks = marks + 1;
END;

CREATE TRIGGER keys_homes_out_ad AFTER DELETE ON keys_users BEGIN
  INSERT INTO keys_homes_out (owner_id, agent_id, number, marks) VALUES (old.owner_id, old.agent_id, old.number, 1)
    ON CONFLICT (owner_id, agent_id, number) DO UPDATE SET marks = marks + 1;
END;

-- The uses given before this: their homes have never heard a name.
INSERT INTO keys_homes_out (owner_id, agent_id, number, marks)
  SELECT DISTINCT owner_id, agent_id, number, 1 FROM keys_users;
