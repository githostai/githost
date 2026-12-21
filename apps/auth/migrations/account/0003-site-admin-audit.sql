-- The audit log's entries for site administrators (@githost/lib/audit): who made this person one, and
-- who ended it. A change with no act in force fails.
CREATE TRIGGER audit_site_admin AFTER UPDATE OF siteAdmin ON Account
  WHEN old.siteAdmin <> new.siteAdmin BEGIN
  INSERT INTO audit_entry SELECT 'site-admin', 'account', new.accountId, 'account', new.accountId,
    CASE old.siteAdmin WHEN 1 THEN json_object('siteAdmin', json('true')) END,
    CASE new.siteAdmin WHEN 1 THEN json_object('siteAdmin', json('true')) END;
END;
