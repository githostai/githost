-- Whether each repository's wiki is on, as repo/facts carries it: a search across wikis shows a page only
-- while it is. Off until its repository says, so a page is never shown on a guess.
ALTER TABLE repos ADD COLUMN has_wiki INTEGER NOT NULL DEFAULT 0;
