-- Which reviewers were told that a pull request's base changed after the commit they were approving was pushed,
-- and when: their approval was refused that once, so they could read it again (pulls-base-read.ts).
CREATE TABLE pull_base_told (
  number INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (number, account_id)
) WITHOUT ROWID;
