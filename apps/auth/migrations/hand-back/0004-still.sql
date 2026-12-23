-- Whether some of a retired agent's work is still its own: a repository failed every try, so its maker is told
-- what nobody was given.
ALTER TABLE HandBack ADD COLUMN still INTEGER NOT NULL DEFAULT 0;
