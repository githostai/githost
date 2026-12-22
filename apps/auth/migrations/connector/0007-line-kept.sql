-- A connection makes tokens and connections too (and codespaces: codespace/0014), which name it in their madeWithId. One that ended
-- by time leaves them working, and connector/prune deletes it soon after, so they become its maker's then, as
-- what a token made does (credential/0016 token_line_kept): the revoke of one above still finds them. One that
-- was revoked ended what it made, and keeps its name here.
CREATE TRIGGER connection_line_kept AFTER DELETE ON ConnectorGrant
  WHEN old.revokedAt IS NULL BEGIN
  UPDATE Token SET madeWithId = old.madeWithId
    WHERE accountId = (SELECT accountId FROM Account) AND madeWithId = old.id;
  UPDATE ConnectorGrant SET madeWithId = old.madeWithId WHERE madeWithId = old.id;
END;
