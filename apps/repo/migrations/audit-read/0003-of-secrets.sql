-- The same log by which secret an entry is of (githost#1072), so that one secret's few entries are found however far
-- back they are, and nothing else is read (AuditSql.selectPage's `secret`). A secret has no id but its name, which its
-- entries hold. Only entries of secrets are in it, so no other entry costs a row more.
CREATE INDEX audit_log_secret ON audit_log (
  coalesce(json_extract(entry, '$.after.name'), json_extract(entry, '$.before.name')),
  json_extract(entry, '$.on.kind'), json_extract(entry, '$.on.id'), seq)
  WHERE json_extract(entry, '$.what') IN ('secret', 'secret-use');
