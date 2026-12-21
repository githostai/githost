-- A withdrawal's cascade writes one audit entry a page for the agents below (githost#686), naming every one,
-- instead of one for each row it takes and each it keeps out. While a row here names the act in force, the
-- triggers that audit those rows one by one stand aside. The page inserts it and deletes it in its own
-- transaction, so it can't outlive the page or quiet any other act's writes. CROSS JOIN reads audit_quiet
-- first: empty, as it is but for a page, the condition reads no row.
CREATE TABLE audit_quiet (act TEXT PRIMARY KEY) WITHOUT ROWID;

DROP TRIGGER audit_access_ai;
CREATE TRIGGER audit_access_ai AFTER INSERT ON access WHEN NOT EXISTS (SELECT 1 FROM audit_quiet q CROSS JOIN audit_act a WHERE a.id = 1 AND q.act = json_extract(a.head, '$.act')) BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'repository', new.repo_id, NULL,
    json_patch(json_object('role', new.role, 'refs', json(new.refs), 'paths', json(new.paths)),
      CASE WHEN new.brought_by IS NULL THEN '{}' ELSE json_object('broughtBy', new.brought_by) END));
END;
DROP TRIGGER audit_access_au;
CREATE TRIGGER audit_access_au AFTER UPDATE ON access
WHEN (old.role IS NOT new.role OR old.refs IS NOT new.refs OR old.paths IS NOT new.paths
  OR old.brought_by IS NOT new.brought_by) AND NOT EXISTS (SELECT 1 FROM audit_quiet q CROSS JOIN audit_act a WHERE a.id = 1 AND q.act = json_extract(a.head, '$.act')) BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'repository', new.repo_id,
    json_patch(json_object('role', old.role, 'refs', json(old.refs), 'paths', json(old.paths)),
      CASE WHEN old.brought_by IS NULL THEN '{}' ELSE json_object('broughtBy', old.brought_by) END),
    json_patch(json_object('role', new.role, 'refs', json(new.refs), 'paths', json(new.paths)),
      CASE WHEN new.brought_by IS NULL THEN '{}' ELSE json_object('broughtBy', new.brought_by) END));
END;
DROP TRIGGER audit_access_ad;
CREATE TRIGGER audit_access_ad AFTER DELETE ON access WHEN NOT EXISTS (SELECT 1 FROM audit_quiet q CROSS JOIN audit_act a WHERE a.id = 1 AND q.act = json_extract(a.head, '$.act')) BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', old.account_id, 'repository', old.repo_id,
    json_patch(json_object('role', old.role, 'refs', json(old.refs), 'paths', json(old.paths)),
      CASE WHEN old.brought_by IS NULL THEN '{}' ELSE json_object('broughtBy', old.brought_by) END), NULL);
END;

DROP TRIGGER audit_shut_out_ai;
CREATE TRIGGER audit_shut_out_ai AFTER INSERT ON shut_out WHEN NOT EXISTS (SELECT 1 FROM audit_quiet q CROSS JOIN audit_act a WHERE a.id = 1 AND q.act = json_extract(a.head, '$.act')) BEGIN
  INSERT INTO audit_entry VALUES ('shut-out', 'account', new.account_id, 'repository', new.repo_id,
    NULL, json_object('shutOut', json('true')));
END;

DROP TRIGGER audit_agent_all_au;
CREATE TRIGGER audit_agent_all_au AFTER UPDATE ON agent_all WHEN old.role IS NOT new.role AND NOT EXISTS (SELECT 1 FROM audit_quiet q CROSS JOIN audit_act a WHERE a.id = 1 AND q.act = json_extract(a.head, '$.act')) BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', new.account_id, 'account',
    (SELECT tenant_id FROM tenant), json_object('role', old.role, 'all', json('true')),
    json_object('role', new.role, 'all', json('true')));
END;
DROP TRIGGER audit_agent_all_ad;
CREATE TRIGGER audit_agent_all_ad AFTER DELETE ON agent_all WHEN NOT EXISTS (SELECT 1 FROM audit_quiet q CROSS JOIN audit_act a WHERE a.id = 1 AND q.act = json_extract(a.head, '$.act')) BEGIN
  INSERT INTO audit_entry VALUES ('role', 'account', old.account_id, 'account',
    (SELECT tenant_id FROM tenant), json_object('role', old.role, 'all', json('true')), NULL);
END;
