-- A stand-in: a person nobody signs in as, whom this site's administrators act as to try what a person can do
-- (githost#747). Decided as the account is made and never changed after, so no ordinary person becomes one. Its
-- way in is a token an administrator makes; signin's stand_ins refuses it any other.
ALTER TABLE Account ADD COLUMN standIn INTEGER NOT NULL DEFAULT 0 CHECK (standIn IN (0, 1));

CREATE TRIGGER stand_in_fixed BEFORE UPDATE OF standIn ON Account WHEN old.standIn <> new.standIn BEGIN
  SELECT RAISE(ABORT, 'a stand-in is decided as the account is made');
END;

CREATE TRIGGER stand_in_never_admin BEFORE UPDATE OF siteAdmin ON Account
  WHEN new.standIn = 1 AND new.siteAdmin = 1 BEGIN
  SELECT RAISE(ABORT, 'a stand-in never administers the site');
END;

CREATE TRIGGER stand_in_never_made_admin BEFORE INSERT ON Account
  WHEN new.standIn = 1 AND new.siteAdmin = 1 BEGIN
  SELECT RAISE(ABORT, 'a stand-in never administers the site');
END;
