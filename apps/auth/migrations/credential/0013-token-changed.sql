-- A live personal token changed in place (PATCH /tokens/:tokenId, githost#548): its name, its limits,
-- an earlier end, or an agent carried on to a later one (PUT /tokens/end). The account's audit log
-- keeps it as it was and as it is, name included, so a rename leaves its old name on record and a
-- widening says from what to what. A revocation is audit_token_revoked's, and a rotation is a new
-- row and a revoked one, so neither comes here.
CREATE TRIGGER audit_token_changed AFTER UPDATE OF name, permissions, repositories, refs, paths, expiresAt ON Token
  WHEN new.kind = 'p' AND old.revokedAt IS NULL AND new.revokedAt IS NULL
    AND (old.name IS NOT new.name OR old.permissions IS NOT new.permissions
      OR old.repositories IS NOT new.repositories OR old.refs IS NOT new.refs
      OR old.paths IS NOT new.paths OR old.expiresAt IS NOT new.expiresAt) BEGIN
  INSERT INTO audit_entry SELECT 'token', 'account', new.accountId, 'account', new.accountId,
    json_object('token', old.tokenId, 'name', old.name, 'full', json(CASE old.full WHEN 1 THEN 'true' ELSE 'false' END),
      'permissions', json(old.permissions), 'repositories', json(old.repositories),
      'refs', json(old.refs), 'paths', json(old.paths), 'expiresAt', old.expiresAt,
      'madeBy', old.madeBy, 'agentsOrg', old.agentsOrg),
    json_object('token', new.tokenId, 'name', new.name, 'full', json(CASE new.full WHEN 1 THEN 'true' ELSE 'false' END),
      'permissions', json(new.permissions), 'repositories', json(new.repositories),
      'refs', json(new.refs), 'paths', json(new.paths), 'expiresAt', new.expiresAt,
      'madeBy', new.madeBy, 'agentsOrg', new.agentsOrg);
END;
