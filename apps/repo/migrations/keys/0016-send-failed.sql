-- How many tries at sending the audit log's copies have failed is kept beside this object's name now
-- (keys-audit.ts), since an account's object, which keeps no saved keys, sends copies too.
DROP TABLE keys_audit_send;
