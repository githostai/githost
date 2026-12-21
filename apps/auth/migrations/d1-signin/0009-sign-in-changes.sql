-- The audit log's entries for ways to sign in and an administrator's sign-in links (@githost/lib/audit).
-- The log is at the person's Account and these tables are here, so no transaction spans the two. A
-- change here writes a row beside itself, in its own batch, and the sweep cron takes each to the
-- Account it's about (src/signin/signin-changes.ts), which writes the entry once; the row goes then.

-- The act a link was made in, so what somebody does with the link can say which it was. Null for one
-- made before this.
ALTER TABLE links ADD COLUMN act TEXT;

-- The act in force: who is changing what's here (an Audit.Act, as JSON), put in by a batch's first
-- statement and taken out by its last. Empty outside one.
CREATE TABLE sign_in_act (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  head TEXT NOT NULL
) STRICT;

-- What a change made now says of who made it: the act in force. A deploy brings this in minutes before
-- the auth that puts one in force, and people join meanwhile, so with none in force it says nobody is
-- known, and why. The auth here always has one: its tests fail on a change without (test/workerd/replay.ts).
CREATE VIEW sign_in_head AS SELECT coalesce((SELECT head FROM sign_in_act),
  json_object('act', lower(hex(randomblob(16))), 'at', CAST(unixepoch('subsec') * 1000 AS INTEGER),
    'by', NULL, 'admin', json('false'), 'through', NULL,
    'from', json_object('act', NULL, 'why', 'during-upgrade'))) AS head;

CREATE TABLE sign_in_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL,
  what TEXT NOT NULL CHECK (what IN ('method', 'link')),
  -- 1: added or made. 0: taken away, or a link used.
  made INTEGER NOT NULL CHECK (made IN (0, 1)),
  head TEXT NOT NULL,
  -- A method's {provider, issuer, subject, email}; a link's {expiresAt}. Kept only until it's delivered.
  detail TEXT NOT NULL,
  -- Its failed deliveries, and when the next is due: one that keeps failing waits behind the others.
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE INDEX sign_in_changes_due ON sign_in_changes (due_at, seq);
-- An account's changes go in order, so each asks whether an earlier one waits.
CREATE INDEX sign_in_changes_account ON sign_in_changes (account_id, seq);

CREATE TRIGGER sign_in_method_ai AFTER INSERT ON identities BEGIN
  INSERT INTO sign_in_changes (account_id, what, made, head, detail)
  VALUES (new.account_id, 'method', 1, (SELECT head FROM sign_in_head),
    json_object('provider', new.provider, 'issuer', new.issuer, 'subject', new.subject, 'email', new.email));
END;

CREATE TRIGGER sign_in_method_ad AFTER DELETE ON identities BEGIN
  INSERT INTO sign_in_changes (account_id, what, made, head, detail)
  VALUES (old.account_id, 'method', 0, (SELECT head FROM sign_in_head),
    json_object('provider', old.provider, 'issuer', old.issuer, 'subject', old.subject, 'email', old.email));
END;

CREATE TRIGGER sign_in_link_ai AFTER INSERT ON links BEGIN
  INSERT INTO sign_in_changes (account_id, what, made, head, detail)
  VALUES (new.account_id, 'link', 1, (SELECT head FROM sign_in_head),
    json_object('expiresAt', new.expires_at));
END;

CREATE TRIGGER sign_in_link_ad AFTER DELETE ON links BEGIN
  INSERT INTO sign_in_changes (account_id, what, made, head, detail)
  VALUES (old.account_id, 'link', 0, (SELECT head FROM sign_in_head),
    json_object('expiresAt', old.expires_at));
END;

-- The ways to sign in that stand as recording begins, by nobody. They're read from this database, in
-- the same migration as the triggers, so none is added or removed unseen between.
INSERT INTO sign_in_changes (account_id, what, made, head, detail)
SELECT account_id, 'method', 1,
  json_object('act', lower(hex(randomblob(16))), 'at', CAST(unixepoch('subsec') * 1000 AS INTEGER),
    'by', NULL, 'admin', json('false'), 'through', NULL,
    'from', json_object('act', NULL, 'why', 'already-there')),
  json_object('provider', provider, 'issuer', issuer, 'subject', subject, 'email', email)
FROM identities ORDER BY created_at;
