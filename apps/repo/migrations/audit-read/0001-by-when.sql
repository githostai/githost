-- The Tenant's audit log by when each thing happened, which is how GET /audit pages it (AuditSql.selectPage):
-- a copy can reach the Tenant long after what it records, and belongs where it happened. Only a Tenant pages
-- its log, so only a Tenant keeps this. An entry's seq is the rowid, which settles two of one moment.
CREATE INDEX audit_log_when ON audit_log (json_extract(entry, '$.at'));
