-- The check-base aspect: the commit each stored merge check's head and base tip share, as the engine
-- found it with the rest. The walk of a moved base (merge-walk.ts) keeps a check only where the move
-- left that commit where it was. An aspect of its own, after issue-commits' drop of an earlier column
-- of the same name, so a restore that remakes merge's tables makes it again.
ALTER TABLE merge_checks ADD COLUMN base_oid TEXT;
