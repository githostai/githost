-- An administrator taking an agent off a repository its own side had taken it off already (reach/0041, githost#898).
-- It stands aside for a page of a mark's cascade, as the others here do.
CREATE TRIGGER audit_shut_out_au AFTER UPDATE OF by_own ON shut_out WHEN old.by_own IS NOT new.by_own AND NOT EXISTS (SELECT 1 FROM audit_quiet q CROSS JOIN audit_act a WHERE a.id = 1 AND q.act = json_extract(a.head, '$.act')) BEGIN
  INSERT INTO audit_entry VALUES ('shut-out', 'account', new.account_id, 'repository', new.repo_id,
    json_object('shutOut', json('true'), 'byOwn', json('true')), json_object('shutOut', json('true')));
END;
