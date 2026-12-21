-- What the person let the app do as them beyond what every connection may (src/connector/connector-open.ts),
-- space-separated, as the Connect page named it: "goals stop". Empty for a connection made before there was
-- anything to name, which keeps what it had and gains nothing.
ALTER TABLE ConnectorGrant ADD COLUMN acts TEXT NOT NULL DEFAULT '';
ALTER TABLE ConnectorCode ADD COLUMN acts TEXT NOT NULL DEFAULT '';

-- The audit log's entries (0002-audit.sql) name them too, so an owner sees what an app was let do.
DROP TRIGGER audit_app_ai;
CREATE TRIGGER audit_app_ai AFTER INSERT ON ConnectorGrant BEGIN
  INSERT INTO audit_entry SELECT 'app', 'account', a.accountId, 'account', a.accountId, NULL,
    json_object('app', new.id, 'client', new.clientId, 'scope', new.scope, 'acts', new.acts,
      'resource', new.resource, 'endsAt', new.endsAt)
  FROM Account a;
END;

DROP TRIGGER audit_app_ended;
CREATE TRIGGER audit_app_ended AFTER UPDATE OF revokedAt ON ConnectorGrant
  WHEN old.revokedAt IS NULL AND new.revokedAt IS NOT NULL BEGIN
  INSERT INTO audit_entry SELECT 'app', 'account', a.accountId, 'account', a.accountId,
    json_object('app', old.id, 'client', old.clientId, 'scope', old.scope, 'acts', old.acts,
      'resource', old.resource, 'endsAt', old.endsAt),
    NULL
  FROM Account a;
END;
