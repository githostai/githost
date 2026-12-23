-- Pull requests come with a copy too (githost#605).
-- 1 once their list was read to its end: a copy made before they came can go on for them.
ALTER TABLE github_import ADD COLUMN pulls INTEGER NOT NULL DEFAULT 0;
-- How many pull requests' reviews were read: GitHub gives one's at a time.
ALTER TABLE github_import ADD COLUMN reviewed INTEGER NOT NULL DEFAULT 0;
-- Those still open on GitHub that didn't come, for their branches aren't here: JSON [{number, title}], the
-- first of them (github-import.ts MAX_ELSEWHERE).
ALTER TABLE github_import ADD COLUMN elsewhere TEXT NOT NULL DEFAULT '[]';
