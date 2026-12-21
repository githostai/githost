-- Whether people who write to the organization's private and internal repositories may bring their own
-- agents there (githost/githost#648). No row: yes, as it starts. Owners set it.
--
-- `no_at`: the Tenant's clock (AccessSetSql.timeAfterMarks) at its latest "no", on the same clock as
-- `access.given_at`. A brought row on a repository that isn't public, given at or before it, stands no more
-- (ReachSql.stands), whatever the setting says later, until the queue removes it (`reach/brought-ended`).
-- One brought after a later "yes" is given past it, so it stands. `cause`: the act that said no, which the
-- removals follow from in the audit log, until they're done (then null).
CREATE TABLE writers_bring (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  allowed INTEGER NOT NULL CHECK (allowed IN (0, 1)),
  no_at INTEGER,
  cause TEXT
) STRICT;

-- The audit log's entries (@githost/lib/audit). The first choice is a change from what no row means.
CREATE TRIGGER audit_writers_bring_ai AFTER INSERT ON writers_bring WHEN new.allowed = 0 BEGIN
  INSERT INTO audit_entry SELECT 'writers-bring', 'everyone', tenant_id, 'organization', tenant_id,
    json_object('allowed', json('true')), json_object('allowed', json('false')) FROM tenant;
END;

CREATE TRIGGER audit_writers_bring_au AFTER UPDATE ON writers_bring
WHEN old.allowed <> new.allowed BEGIN
  INSERT INTO audit_entry SELECT 'writers-bring', 'everyone', tenant_id, 'organization', tenant_id,
    json_object('allowed', json(CASE WHEN old.allowed = 1 THEN 'true' ELSE 'false' END)),
    json_object('allowed', json(CASE WHEN new.allowed = 1 THEN 'true' ELSE 'false' END)) FROM tenant;
END;
