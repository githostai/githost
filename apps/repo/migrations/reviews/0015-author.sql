-- An author's entries, by repository: author: and involves: read a person's own entries from here when
-- they're few, rather than walking the order (#580). An entry's author never changes, so this is
-- written once, when the entry is.
CREATE INDEX reviews_author ON reviews (author_id, repo_id);
