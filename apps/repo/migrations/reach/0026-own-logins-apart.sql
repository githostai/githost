-- The Tenant's own accounts (its person, its agents) keep their logins from their accounts rows, so
-- the fill (reach/logins) never reads them: their refreshed_at is the largest a number can safely be
-- (OWN_REFRESHED, reach-sql.ts), past any fill's reach in logins_refreshed, so a step's walk of the
-- stalest starts at the first login it fills, however many agents the Tenant has. One that stops
-- being its own, kept by a grant or membership, is filled first again.
DROP TRIGGER logins_account_ai;

DROP TRIGGER logins_account_ad;

CREATE TRIGGER logins_account_ai AFTER INSERT ON accounts WHEN new.kind <> 'Organization' BEGIN
  INSERT INTO logins (account_id, login_lc, refreshed_at, holds)
    VALUES (new.account_id, lower(new.login), 9007199254740991, 1)
    ON CONFLICT (account_id) DO UPDATE SET holds = holds + 1, login_lc = excluded.login_lc,
      refreshed_at = excluded.refreshed_at;
END;

CREATE TRIGGER logins_account_ad AFTER DELETE ON accounts WHEN old.kind <> 'Organization' BEGIN
  UPDATE logins SET holds = holds - 1, refreshed_at = 0 WHERE account_id = old.account_id;
  DELETE FROM logins WHERE account_id = old.account_id AND holds <= 0;
END;

-- The own accounts already here, as the triggers would have put them.
UPDATE logins SET refreshed_at = 9007199254740991
  WHERE account_id IN (SELECT account_id FROM accounts WHERE kind <> 'Organization');
