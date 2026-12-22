-- The accounts that are stand-ins (githost#747): people nobody signs in as, whom this site's administrators act
-- as. A row is written as the account is made, before anyone could sign in to it, and stays. No way to sign in is
-- ever added to one, whatever the code that adds it checks: each refusal reads as `refused_stand_in`
-- (packages/directory/src/d1.ts classify).
CREATE TABLE stand_ins (
  account_id INTEGER PRIMARY KEY NOT NULL
) STRICT;

CREATE TRIGGER stand_in_no_method_bi BEFORE INSERT ON identities
  WHEN EXISTS (SELECT 1 FROM stand_ins WHERE account_id = new.account_id) BEGIN
  SELECT RAISE(ABORT, 'refused_stand_in');
END;

CREATE TRIGGER stand_in_no_method_bu BEFORE UPDATE OF account_id ON identities
  WHEN EXISTS (SELECT 1 FROM stand_ins WHERE account_id = new.account_id) BEGIN
  SELECT RAISE(ABORT, 'refused_stand_in');
END;

CREATE TRIGGER stand_in_no_link_bi BEFORE INSERT ON links
  WHEN EXISTS (SELECT 1 FROM stand_ins WHERE account_id = new.account_id) BEGIN
  SELECT RAISE(ABORT, 'refused_stand_in');
END;

CREATE TRIGGER stand_in_no_link_bu BEFORE UPDATE OF account_id ON links
  WHEN EXISTS (SELECT 1 FROM stand_ins WHERE account_id = new.account_id) BEGIN
  SELECT RAISE(ABORT, 'refused_stand_in');
END;

-- Nobody who can sign in, or was offered a link to, becomes one.
CREATE TRIGGER stand_in_new_bi BEFORE INSERT ON stand_ins
  WHEN EXISTS (SELECT 1 FROM identities WHERE account_id = new.account_id)
    OR EXISTS (SELECT 1 FROM links WHERE account_id = new.account_id) BEGIN
  SELECT RAISE(ABORT, 'refused_signs_in');
END;

CREATE TRIGGER stand_in_stays_bu BEFORE UPDATE ON stand_ins BEGIN
  SELECT RAISE(ABORT, 'a stand-in stays one');
END;

CREATE TRIGGER stand_in_stays_bd BEFORE DELETE ON stand_ins BEGIN
  SELECT RAISE(ABORT, 'a stand-in stays one');
END;
