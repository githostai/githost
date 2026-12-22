-- Every account whose Inbox this repository has written to (githost#551). A deleted issue's words have to
-- leave each Inbox they may be in, and nothing else remembers them all: a mentioned team's members and a
-- watch that has answered leave no row of their own.
CREATE TABLE inboxes_told (
  account_id INTEGER PRIMARY KEY
) STRICT;
-- Those told before this kept them, as far as the repository's own rows say. Whoever opened an issue,
-- commented, or was assigned or mentioned is subscribed to it, and stays a row there once they
-- unsubscribe, so its comments needn't be read. Below 1 is nobody, or one of githost's bots, which have no
-- Inbox.
INSERT OR IGNORE INTO inboxes_told (account_id)
  SELECT account_id FROM issue_subscriptions WHERE account_id > 0;
INSERT OR IGNORE INTO inboxes_told (account_id)
  SELECT account_id FROM repo_subscriptions WHERE account_id > 0;
INSERT OR IGNORE INTO inboxes_told (account_id)
  SELECT account_id FROM watches WHERE account_id > 0;
