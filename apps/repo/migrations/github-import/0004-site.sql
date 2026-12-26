-- What puts the repository's website online on GitHub's side, where a copy finds out (githost#1115), so that its page can
-- say to keep it. Both NULL: not known.
-- 1 where the repository is private there, 0 where it's public.
ALTER TABLE github_import ADD COLUMN there_private INTEGER;
-- JSON: the host, and when it last put something online.
ALTER TABLE github_import ADD COLUMN site TEXT;
