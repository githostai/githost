-- Each repository's topics, as repo/facts carries them: a JSON array of names. Empty until its facts
-- say otherwise; a repository nobody has given topics has none to fill.
ALTER TABLE repos ADD COLUMN topics TEXT NOT NULL DEFAULT '[]';
