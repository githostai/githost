-- The same log by who did each thing, and when, which is how a page of one person's or agent's acts is read
-- (AuditSql.selectPage's `by`). A thing that followed from another names whoever began it, so they're here too.
CREATE INDEX audit_log_by ON audit_log (json_extract(entry, '$.by.id'), json_extract(entry, '$.at'));
