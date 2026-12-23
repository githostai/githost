-- Who keeps an agent off a repository (githost#898). 0: an administrator, or it was written before this was kept,
-- and only an administrator gives it a role again. 1: its own person had brought it, and they or an agent above it
-- took it off, so its person may bring it back.
ALTER TABLE shut_out ADD COLUMN by_own INTEGER NOT NULL DEFAULT 0;

-- An administrator taking off one its own side had already.
CREATE TRIGGER audit_shut_out_au AFTER UPDATE OF by_own ON shut_out WHEN old.by_own IS NOT new.by_own BEGIN
  INSERT INTO audit_entry VALUES ('shut-out', 'account', new.account_id, 'repository', new.repo_id,
    json_object('shutOut', json('true'), 'byOwn', json('true')), json_object('shutOut', json('true')));
END;
