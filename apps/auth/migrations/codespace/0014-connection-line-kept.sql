-- Codespace, version 14: a connection that ended by time is deleted soon after, and a codespace made through it
-- goes on, so it becomes the connection's maker's, as one a token made does (0010 codespace_line_kept).
CREATE TRIGGER codespace_connection_line_kept AFTER DELETE ON ConnectorGrant
  WHEN old.revokedAt IS NULL BEGIN
  UPDATE Codespace SET madeWithId = old.madeWithId WHERE madeWithId = old.id;
END;
