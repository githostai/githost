-- The commits of pull requests closed or merged on GitHub, which come after the project's own code (githost#1025).
-- JSON (github-commits.ts Kept): how far they are, and what came of them. NULL: not begun, as in a copy from before.
ALTER TABLE github_import ADD COLUMN commits TEXT;
