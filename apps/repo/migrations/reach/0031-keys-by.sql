-- The repositories where one account saved a key or let someone use one, from the entries each repository's keys
-- object copies here (audit_log's `key` and `key-use`): who, then which repository, from the key's id
-- (`r<repository>.<number>`). What they still have there is the keys object's to say (reach-keys-ops.ts keysBy).
CREATE INDEX audit_log_keys_by ON audit_log (
  coalesce(json_extract(entry, '$.after.givenBy'), json_extract(entry, '$.after.savedBy')),
  CAST(substr(json_extract(entry, '$.on.id'), 2, instr(json_extract(entry, '$.on.id'), '.') - 2) AS INTEGER)
) WHERE json_extract(entry, '$.what') IN ('key', 'key-use');
