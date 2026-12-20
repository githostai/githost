-- Each public repository's topics (githost/githost#347): a JSON array of names, null while it's
-- private, as its description is. repo_topics indexes them for `topic:`, one row a topic a public
-- repository has, kept by triggers as repos_fts is, written only when what they index changes. A repository nobody has given topics has none to fill.
ALTER TABLE repo_facts ADD COLUMN topics TEXT;

CREATE TABLE repo_topics (
  topic TEXT NOT NULL,
  id INTEGER NOT NULL,
  PRIMARY KEY (topic, id)
) WITHOUT ROWID;

CREATE TRIGGER repo_topics_ai AFTER INSERT ON repo_facts WHEN new.public = 1 AND new.topics IS NOT NULL BEGIN INSERT OR IGNORE INTO repo_topics (topic, id) SELECT value, new.id FROM json_each(new.topics); END;

CREATE TRIGGER repo_topics_au AFTER UPDATE OF topics, public ON repo_facts WHEN old.topics IS NOT new.topics OR old.public IS NOT new.public BEGIN DELETE FROM repo_topics WHERE id = old.id AND topic IN (SELECT value FROM json_each(coalesce(old.topics, '[]'))); INSERT OR IGNORE INTO repo_topics (topic, id) SELECT value, new.id FROM json_each(coalesce(new.topics, '[]')) WHERE new.public = 1; END;

CREATE TRIGGER repo_topics_ad AFTER DELETE ON repo_facts BEGIN DELETE FROM repo_topics WHERE id = old.id AND topic IN (SELECT value FROM json_each(coalesce(old.topics, '[]'))); END;
