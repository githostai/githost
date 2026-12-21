-- Which token made this one, when a token did (madeWith 'token'): its id, in the maker's account
-- (madeBy). A full-access token is its person, so what it makes outlives it, as what a person makes
-- signed in outlives that session; this keeps the line, so the Security log can name the token and
-- ending what came from one stays possible. Null where no token made it.
ALTER TABLE Token ADD COLUMN madeWithToken TEXT;

-- What a token made, for its revoke to end with it, all the way down (credential-sql.ts
-- revokeTokensMadeWith). Only rows a token made carry it, so the index holds only those.
CREATE INDEX TokenMadeWithToken ON Token (accountId, madeWithToken) WHERE madeWithToken IS NOT NULL;

-- A token's revoke names the agents it made, which live in their own accounts and go on working: its
-- person can retire them (the Tokens page offers it). The first 100, by id; TokenAgent has them all.
DROP TRIGGER audit_token_revoked;
CREATE TRIGGER audit_token_revoked AFTER UPDATE OF revokedAt ON Token
  WHEN new.kind = 'p' AND old.revokedAt IS NULL AND new.revokedAt IS NOT NULL BEGIN
  INSERT INTO audit_entry SELECT 'token', 'account', new.accountId, 'account', new.accountId,
    json_object('token', old.tokenId, 'full', json(CASE old.full WHEN 1 THEN 'true' ELSE 'false' END),
      'permissions', json(old.permissions), 'repositories', json(old.repositories),
      'refs', json(old.refs), 'paths', json(old.paths), 'expiresAt', old.expiresAt,
      'madeBy', old.madeBy, 'agentsOrg', old.agentsOrg,
      'madeAgents', (SELECT json_group_array(agentId) FROM
        (SELECT agentId FROM TokenAgent WHERE tokenId = old.tokenId ORDER BY agentId LIMIT 100))),
    NULL;
END;
