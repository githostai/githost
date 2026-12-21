-- What made this token, when that wasn't its person signed in: with madeWith 'token', the token's id, in
-- the maker's account (madeBy). A full-access token is its person, so it makes tokens too; this keeps
-- the line, so revoking one ends what came from it. Null where nothing is recorded.
ALTER TABLE Token ADD COLUMN madeWithId TEXT;

-- What a token made, for its revoke to end with it, all the way down (credential-sql.ts
-- revokeTokensMadeWith). Only rows a token made carry it, so the index holds only those.
CREATE INDEX TokenMadeWithId ON Token (accountId, madeWithId) WHERE madeWithId IS NOT NULL;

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

-- An ended token is deleted after 90 days (pruneEndedTokens). What it made may still work, when its own
-- end was moved earlier after it made them, so they become its maker's then, and the line holds: the
-- revoke of one above it still finds them. One that was revoked ended what it made, so it leaves none.
-- AFTER, not BEFORE: a page may delete a maker and what it made in one statement, and SQLite leaves a
-- BEFORE trigger that changes a row its own statement is still to delete undefined.
CREATE TRIGGER token_line_kept AFTER DELETE ON Token
  WHEN old.kind = 'p' AND old.revokedAt IS NULL BEGIN
  UPDATE Token SET madeWithId = old.madeWithId
    WHERE accountId = old.accountId AND madeWithId = old.tokenId;
END;
