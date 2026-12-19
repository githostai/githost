-- The refs aspect, version 19: the changes to a value reclaim counts as a root (refs and kept_tips,
-- as its ROOTS queries select them) that ref_log doesn't have go in the roots log (migrations/
-- roots-log). ref_log has a row for every move of a ref, with the tip before and after
-- (refs-sql.ts applyRefCommands), so a branch pushed to writes nothing more here: reclaim reads it
-- there (packs-sql.ts selectChanged). Left for these: what an annotated tag peels to, and a kept tip
-- whose window ended. Triggers, not the write paths, so no write leaves one out; with the table, so a
-- migration or a restore that rebuilds it makes them again here. roots-log.test.ts checks every root
-- table's changes are seen.
CREATE TRIGGER refs_roots_in AFTER INSERT ON refs WHEN new.peeled IS NOT NULL BEGIN
  INSERT INTO pack_roots_changed (oid) VALUES (new.peeled);
END;
CREATE TRIGGER refs_roots_out AFTER DELETE ON refs WHEN old.peeled IS NOT NULL BEGIN
  INSERT INTO pack_roots_changed (oid) VALUES (old.peeled);
END;
CREATE TRIGGER refs_roots_moved AFTER UPDATE OF peeled ON refs WHEN old.peeled IS NOT new.peeled BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.peeled WHERE new.peeled IS NOT NULL;
  INSERT INTO pack_roots_changed (oid) SELECT old.peeled WHERE old.peeled IS NOT NULL;
END;
CREATE TRIGGER kept_tips_roots_in AFTER INSERT ON kept_tips WHEN new.peeled IS NOT NULL BEGIN
  INSERT INTO pack_roots_changed (oid) VALUES (new.peeled);
END;
CREATE TRIGGER kept_tips_roots_out AFTER DELETE ON kept_tips BEGIN
  INSERT INTO pack_roots_changed (oid) VALUES (old.oid);
  INSERT INTO pack_roots_changed (oid) SELECT old.peeled WHERE old.peeled IS NOT NULL;
END;
CREATE TRIGGER kept_tips_roots_moved AFTER UPDATE OF oid, peeled ON kept_tips BEGIN
  INSERT INTO pack_roots_changed (oid) SELECT new.oid WHERE old.oid IS NOT new.oid;
  INSERT INTO pack_roots_changed (oid) SELECT old.oid WHERE old.oid IS NOT new.oid;
  INSERT INTO pack_roots_changed (oid) SELECT new.peeled WHERE new.peeled IS NOT NULL AND old.peeled IS NOT new.peeled;
  INSERT INTO pack_roots_changed (oid) SELECT old.peeled WHERE old.peeled IS NOT NULL AND old.peeled IS NOT new.peeled;
END;
