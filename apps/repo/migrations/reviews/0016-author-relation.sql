-- How an entry's author stood to its repository when they wrote it, as the Repo keeps it: search's
-- author_association (#323). Null for one last sent before this: its Repo says it with its next change.
ALTER TABLE reviews ADD COLUMN author_relation TEXT;
