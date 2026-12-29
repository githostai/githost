-- The fetch of the code under way (github-code.ts Fetch, as JSON): its pack job, and the room held for it. The object's
-- own, never shown. NULL: none (githost#1180).
ALTER TABLE github_import ADD COLUMN fetch TEXT;
