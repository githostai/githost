-- A person's open pull requests in the waiting order, read from their own rows: a list narrowed to
-- one person (review-requested:, mentions:, and Home's lists) pages by this index, reading a page
-- and one more however many other pull requests are open. `waiting_since` is the entry's while it's
-- an open pull request and null otherwise. It's written when the person joins the entry, and again
-- on each of the entry's rows when the entry's own moves, opens or closes, which is rarer than an
-- update: waiting_since moves only when whom it waits on changes.
ALTER TABLE review_people ADD COLUMN waiting_since INTEGER;

UPDATE review_people SET waiting_since = (
  SELECT v.waiting_since FROM reviews v
  WHERE v.repo_id = review_people.repo_id AND v.number = review_people.number
    AND v.kind = 'pull' AND v.state = 'open'
);

CREATE INDEX review_people_waiting ON review_people (account_id, waiting_since, repo_id, number)
  WHERE waiting_since IS NOT NULL;
