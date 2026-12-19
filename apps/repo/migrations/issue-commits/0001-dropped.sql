-- A commit of only issue files no longer stands for the code under it, nor does one written as an issue:
-- issues aren't files, and every commit is judged as the push it is.
DROP INDEX pulls_code_oid;
ALTER TABLE pulls DROP COLUMN code_oid;
ALTER TABLE merge_checks DROP COLUMN base_oid;
ALTER TABLE commit_pushes DROP COLUMN stands_for;
ALTER TABLE commit_pushes DROP COLUMN stands_since;
ALTER TABLE commit_pushes DROP COLUMN written_as;
