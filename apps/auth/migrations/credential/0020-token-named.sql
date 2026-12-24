-- A token made or revoked goes to the account's audit log by its name, as a changed one does (0013): somebody
-- who took one away, or finds one was, sees which. Entries from before this have only its id.
DROP TRIGGER audit_token_ai;
CREATE TRIGGER audit_token_ai AFTER INSERT ON Token WHEN new.kind = 'p' BEGIN
  INSERT INTO audit_entry SELECT 'token', 'account', new.accountId, 'account', new.accountId, NULL,
    json_object('token', new.tokenId, 'name', new.name, 'full', json(CASE new.full WHEN 1 THEN 'true' ELSE 'false' END),
      'permissions', json(new.permissions), 'repositories', json(new.repositories),
      'refs', json(new.refs), 'paths', json(new.paths), 'expiresAt', new.expiresAt,
      'madeBy', new.madeBy, 'agentsOrg', new.agentsOrg);
END;

DROP TRIGGER audit_token_revoked;
CREATE TRIGGER audit_token_revoked AFTER UPDATE OF revokedAt ON Token
  WHEN new.kind = 'p' AND old.revokedAt IS NULL AND new.revokedAt IS NOT NULL BEGIN
  INSERT INTO audit_entry SELECT 'token', 'account', new.accountId, 'account', new.accountId,
    json_object('token', old.tokenId, 'name', old.name, 'full', json(CASE old.full WHEN 1 THEN 'true' ELSE 'false' END),
      'permissions', json(old.permissions), 'repositories', json(old.repositories),
      'refs', json(old.refs), 'paths', json(old.paths), 'expiresAt', old.expiresAt,
      'madeBy', old.madeBy, 'agentsOrg', old.agentsOrg,
      'madeAgents', (SELECT json_group_array(agentId) FROM
        (SELECT agentId FROM TokenAgent WHERE tokenId = old.tokenId ORDER BY agentId LIMIT 100))),
    NULL;
END;
