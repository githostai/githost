-- The code comes with a copy too, before the rest, into a repository that has none (githost#1180).
-- JSON (github-import.ts Code): how far it is, and what came of it. NULL: a copy into a repository that had its own.
ALTER TABLE github_import ADD COLUMN code TEXT;
-- JSON (github-import.ts OnlyThere): what the project has on GitHub that no copy brings. NULL: not known.
ALTER TABLE github_import ADD COLUMN only_there TEXT;
