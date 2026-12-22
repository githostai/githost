-- Every account whose Inbox this repository has written to (githost#551). A deleted issue's words have to
-- leave each Inbox they may be in, and nothing else remembers them all: a mentioned team's members and a
-- watch that has answered leave no row of their own.
CREATE TABLE inboxes_told (
  account_id INTEGER PRIMARY KEY
) STRICT;
-- Those told before this kept them, as far as the repository's own rows say. Below 1 is nobody, or one of
-- githost's bots, which have no Inbox. A statement each: a compound SELECT here takes five terms at most.
INSERT OR IGNORE INTO inboxes_told (account_id)
  SELECT account_id FROM issue_subscriptions WHERE account_id > 0;
INSERT OR IGNORE INTO inboxes_told (account_id)
  SELECT author_id FROM issues WHERE author_id > 0;
INSERT OR IGNORE INTO inboxes_told (account_id)
  SELECT author_id FROM issue_comments WHERE author_id > 0;
INSERT OR IGNORE INTO inboxes_told (account_id)
  SELECT account_id FROM issue_assignees WHERE account_id > 0;
INSERT OR IGNORE INTO inboxes_told (account_id)
  SELECT account_id FROM issue_mentions WHERE account_id > 0;
INSERT OR IGNORE INTO inboxes_told (account_id)
  SELECT account_id FROM repo_subscriptions WHERE account_id > 0;
INSERT OR IGNORE INTO inboxes_told (account_id)
  SELECT account_id FROM watches WHERE account_id > 0;
