-- The audit log's entries for the secrets at one level, and for who may use each (@githost/lib/audit): written
-- by these triggers, so no change of either goes unrecorded, and one with no act in force fails.
--
-- A secret has no id but its name, so its entries hold the name. Never its value, sealed or not: a new value
-- shows as a new `version`, which a holder's write-back (a refreshed login) leaves as it was.

-- Whose secrets these are, and what gets them: written by the entry after this one (codespaces-sql.ts).
CREATE TABLE codespaces_level (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  kind TEXT NOT NULL CHECK (kind IN ('repository', 'account')),
  id INTEGER NOT NULL,
  used_for TEXT NOT NULL CHECK (used_for IN ('codespaces', 'actions'))
);

CREATE TRIGGER audit_codespaces_secrets_ai AFTER INSERT ON codespaces_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, kind, id, NULL,
    json_patch(
      json_object('name', new.name, 'for', used_for, 'version', new.version, 'visibility', new.visibility,
        'agents', new.agents, 'where', json(new.place)),
      iif(new.sealed_as IS NULL, '{}', json_object('restoredFrom', new.sealed_as))) FROM codespaces_level;
END;

CREATE TRIGGER audit_codespaces_secrets_au AFTER UPDATE ON codespaces_secrets
WHEN old.version IS NOT new.version OR old.visibility IS NOT new.visibility OR old.agents IS NOT new.agents
  OR old.place IS NOT new.place BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, kind, id,
    json_object('name', old.name, 'for', used_for, 'version', old.version, 'visibility', old.visibility,
      'agents', old.agents, 'where', json(old.place)),
    json_object('name', new.name, 'for', used_for, 'version', new.version, 'visibility', new.visibility,
      'agents', new.agents, 'where', json(new.place)) FROM codespaces_level;
END;

CREATE TRIGGER audit_codespaces_secrets_ad AFTER DELETE ON codespaces_secrets BEGIN
  INSERT INTO audit_entry SELECT 'secret', NULL, NULL, kind, id,
    json_object('name', old.name, 'for', used_for, 'version', old.version, 'visibility', old.visibility,
      'agents', old.agents, 'where', json(old.place)), NULL FROM codespaces_level;
END;

-- Each repository or agent it's selected for. A secret that goes takes these with it, and its own entry says so:
-- it's deleted first, so they add none.
CREATE TRIGGER audit_codespaces_selected_ai AFTER INSERT ON codespaces_selected BEGIN
  INSERT INTO audit_entry SELECT 'secret-use', 'repository', new.repo_id, kind, id, NULL,
    json_object('name', new.name, 'for', used_for) FROM codespaces_level;
END;

CREATE TRIGGER audit_codespaces_selected_ad AFTER DELETE ON codespaces_selected
WHEN EXISTS (SELECT 1 FROM codespaces_secrets WHERE name = old.name) BEGIN
  INSERT INTO audit_entry SELECT 'secret-use', 'repository', old.repo_id, kind, id,
    json_object('name', old.name, 'for', used_for), NULL FROM codespaces_level;
END;

-- An agent can be given one secret by several (0004): its entries say when it first gets it, and when nobody who
-- gave it is left.
CREATE TRIGGER audit_codespaces_agent_givings_ai AFTER INSERT ON codespaces_agent_givings
WHEN NOT EXISTS (SELECT 1 FROM codespaces_agent_givings
  WHERE name = new.name AND agent_id = new.agent_id AND giver_id <> new.giver_id) BEGIN
  INSERT INTO audit_entry SELECT 'secret-use', 'account', new.agent_id, kind, id, NULL,
    json_object('name', new.name, 'for', used_for) FROM codespaces_level;
END;

CREATE TRIGGER audit_codespaces_agent_givings_ad AFTER DELETE ON codespaces_agent_givings
WHEN EXISTS (SELECT 1 FROM codespaces_secrets WHERE name = old.name)
  AND NOT EXISTS (SELECT 1 FROM codespaces_agent_givings WHERE name = old.name AND agent_id = old.agent_id) BEGIN
  INSERT INTO audit_entry SELECT 'secret-use', 'account', old.agent_id, kind, id,
    json_object('name', old.name, 'for', used_for), NULL FROM codespaces_level;
END;
