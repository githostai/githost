-- Connecting an app is the one yes: it acts as its person in everything they can do signed in (githost#583),
-- so nothing is approved by name any more and the acts 0004 kept go, with the audit triggers that named them.
DROP TRIGGER audit_app_ai;
DROP TRIGGER audit_app_ended;
ALTER TABLE ConnectorGrant DROP COLUMN acts;
ALTER TABLE ConnectorCode DROP COLUMN acts;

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
