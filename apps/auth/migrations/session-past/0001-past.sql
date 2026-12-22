-- An agent's sessions past the newest it keeps as rows of Session (KEEP_SESSIONS): one small row each, for
-- good, so a commit made years ago still opens the conversation it came from (githost/githost#765).
-- Session itself stays short, because most of what an agent does reads it whole.
--
-- SessionState.prunedBefore is read by nothing from here on. It stays for one release, so the one before this
-- still runs on an object that has this.
CREATE TABLE SessionPast (
  accountId INTEGER NOT NULL,
  id TEXT NOT NULL,
  startedAt INTEGER NOT NULL,
  -- When its conversation began (SessionFrom), or the session, whichever came first: who took the
  -- agent on since reads only what began after.
  began INTEGER NOT NULL,
  -- Whose computer it ran on (SessionMachine.askedId): they read it too. Null for a runner's.
  askedId INTEGER,
  -- Claude Code's own name for the conversation: one resumed on a person's computer began when the first
  -- session of the same name did. Null when none was heard.
  nativeId TEXT,
  -- The session that renewed it, as JSON Session.RenewedBy. Null when none did.
  renewedBy TEXT,
  -- Its row as it was when it moved here, with its guide's columns, as JSON Session.Row. A column that
  -- Session has gained since isn't in it, and reads as null.
  record TEXT NOT NULL,
  PRIMARY KEY (accountId, id)
) WITHOUT ROWID;

CREATE INDEX SessionPastStarted ON SessionPast (accountId, startedAt, id);
CREATE INDEX SessionPastNative ON SessionPast (accountId, nativeId, began) WHERE nativeId IS NOT NULL;
