-- The threads aspect: the notification list. A thread is keyed like the slot that rings it
-- (`<repoId>|<Type>|<id>`, `0|…` for a subject with no repository, `account|<Type>|<event>` for
-- an account notice). repo, subject, actor and watch are the contract's shapes as JSON; repo_id
-- is the repository's, for the list's filter.
CREATE TABLE threads (
  thread_id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  repo_id INTEGER,
  repo TEXT,
  subject TEXT NOT NULL,
  reason TEXT NOT NULL,
  unread INTEGER NOT NULL DEFAULT 1,
  done INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  last_read_at INTEGER,
  actor TEXT,
  retired_mention_id INTEGER,
  watch TEXT,
  -- Who's asking (design/inbox.md): an agent's line carries the asker's relation to the agent
  -- (person, tree, teammate, reader) and the asker's role on the repository, as the settle turn that
  -- rang it read them. Null on a person's Inbox, and where the line has no actor.
  relation TEXT,
  role TEXT
);

CREATE INDEX threads_list ON threads (done, updated_at, thread_id);

CREATE INDEX threads_repo ON threads (repo_id, updated_at);

-- The unread count every signed-in page's header asks for (countUnread): only the unread threads
-- still open, so the count visits those few and not every open thread the Inbox has kept, read or
-- not (threads_list leads with done, which every open thread shares). Keyed by repository, so a
-- token limited to some repositories probes it. #393 journey 1.
CREATE INDEX threads_unread ON threads (repo_id) WHERE unread = 1 AND done = 0;

-- Read markers for things that aren't threads (the home feed, a project's record).
CREATE TABLE marks (
  thing TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);

-- Events seen, so a redelivery changes nothing (queues are at least once); forgotten after a week.
CREATE TABLE seen (
  event TEXT PRIMARY KEY,
  at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX seen_at ON seen (at);
