-- What the account is looking at: a page about a subject, by the subject's key, since it may have no
-- thread yet. A push about it waits until `until`. It takes the place of `viewing`, which went by a
-- thread's id and which nothing ever wrote; that one goes once no version that reads it is running.
CREATE TABLE looking (
  key TEXT PRIMARY KEY,
  until INTEGER NOT NULL
) WITHOUT ROWID;
