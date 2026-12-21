-- The audit log's entries for connected apps (@githost/lib/audit): one connected, with what it may
-- reach, and one that ended before its time. An app is named by its connection's id and its metadata
-- document's URL, never by the name it gave itself (free text). A connection made or ended with no
-- act in force fails. Its last use moving writes nothing, nor does one running out (its entry has when).
CREATE TRIGGER audit_app_ai AFTER INSERT ON ConnectorGrant BEGIN
  INSERT INTO audit_entry SELECT 'app', 'account', a.accountId, 'account', a.accountId, NULL,
    json_object('app', new.id, 'client', new.clientId, 'scope', new.scope,
      'resource', new.resource, 'endsAt', new.endsAt)
  FROM Account a;
END;

CREATE TRIGGER audit_app_ended AFTER UPDATE OF revokedAt ON ConnectorGrant
  WHEN old.revokedAt IS NULL AND new.revokedAt IS NOT NULL BEGIN
  INSERT INTO audit_entry SELECT 'app', 'account', a.accountId, 'account', a.accountId,
    json_object('app', old.id, 'client', old.clientId, 'scope', old.scope,
      'resource', old.resource, 'endsAt', old.endsAt),
    NULL
  FROM Account a;
END;
