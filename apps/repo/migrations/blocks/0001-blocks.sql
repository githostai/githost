-- Whom this account or organization has blocked (githost/githost#363), as GitHub's /user/blocks and /orgs/{org}/blocks:
-- a person, or an agent by its own login. Blocked, they and every agent whose chain runs through them can't write in
-- the repositories this Tenant answers for: no issue, pull request, comment, reaction or push. Reading isn't touched.
-- ReachOps.role reads it for the principal and each link (an indexed lookup of at most MAX_CHAIN + 1 ids).
CREATE TABLE blocks (
  blocked_id INTEGER PRIMARY KEY,
  blocked_at INTEGER NOT NULL,
  -- Who blocked them: the person, or an owner of the organization.
  by_id INTEGER NOT NULL
) STRICT;

-- The audit log's entries (@githost/lib/audit): `on` the account or organization that blocked.
CREATE TRIGGER audit_blocks_ai AFTER INSERT ON blocks BEGIN
  INSERT INTO audit_entry SELECT 'block', 'account', new.blocked_id,
    CASE kind WHEN 'Organization' THEN 'organization' ELSE 'account' END, tenant_id,
    NULL, json_object('blocked', json('true')) FROM tenant;
END;

CREATE TRIGGER audit_blocks_ad AFTER DELETE ON blocks BEGIN
  INSERT INTO audit_entry SELECT 'block', 'account', old.blocked_id,
    CASE kind WHEN 'Organization' THEN 'organization' ELSE 'account' END, tenant_id,
    json_object('blocked', json('true')), NULL FROM tenant;
END;
