-- The transcript aspect of the Account Domain (src/transcript/).
--
-- At an agent's own object: each session's transcript, as its runner appends it by offset. The
-- bytes are in R2, an object per append; here, how much there is, what's still kept and whether
-- it's closed, the parts and their keys, and the keys of parts that went, for the retention pass to
-- delete from R2 after a grace.
CREATE TABLE Transcript (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  -- Where it ends: every byte ever appended.
  bytes INTEGER NOT NULL,
  -- The first byte still kept: past MAX_BYTES the oldest parts go.
  keptFrom INTEGER NOT NULL,
  parts INTEGER NOT NULL,
  -- Closed by its runner's final append: it takes no more.
  finalAt INTEGER,
  -- Days it's kept after its session ends; null for TRANSCRIPT_DAYS.
  keepDays INTEGER,
  -- Where the parts still to be merged begin (the run; src/transcript/transcript-ops.ts
  -- mergeParts): before it, every part is settled, SMALL or more, or a small one a large part cut
  -- off. Merging moves it on.
  runFrom INTEGER NOT NULL DEFAULT 0,
  -- The run reached MERGE_AT parts at an append; the transcript/merge message clears it when the
  -- run is below that again.
  mergeDue INTEGER NOT NULL DEFAULT 0,
  -- A transcript deleted for good by a person who may (transcript-ops.ts deleteTranscript): when, and
  -- by whom. Its parts and whole go at the next retention pass, as a pruned session's do, but its row
  -- stays while its session is kept, so its reads are a 410 and a later append is refused `deleted`,
  -- never taken as the start of a new one.
  deletedAt INTEGER,
  deletedBy INTEGER,
  PRIMARY KEY (accountId, session)
) WITHOUT ROWID;

CREATE INDEX TranscriptMergeDue ON Transcript (accountId, mergeDue);

CREATE TABLE TranscriptPart (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  start INTEGER NOT NULL,
  length INTEGER NOT NULL,
  -- Its R2 object: unique per append, so two racing appends never write each other's bytes.
  objectKey TEXT NOT NULL,
  PRIMARY KEY (accountId, session, start)
) WITHOUT ROWID;

-- Keys of parts that went (dropped, or their session's transcript let go), deleted from R2 once
-- `after` passes, so a read that found them still reads them.
CREATE TABLE TranscriptGone (
  accountId INTEGER NOT NULL,
  objectKey TEXT NOT NULL,
  after INTEGER NOT NULL,
  PRIMARY KEY (accountId, objectKey)
) WITHOUT ROWID;

CREATE INDEX TranscriptGoneAfter ON TranscriptGone (accountId, after);

-- The retention pass's wake mark: when it's next due, and the generation its one queued message
-- carries (a sooner time takes a new one, and the later message finds itself stale).
CREATE TABLE TranscriptRetention (
  accountId INTEGER PRIMARY KEY,
  dueAt INTEGER NOT NULL,
  generation INTEGER NOT NULL
);

-- The merge's wake mark: a row while the one transcript/merge message is queued. The message
-- deletes it first, so an append that finds a run due after a dropped message queues another.
CREATE TABLE TranscriptMerge (
  accountId INTEGER PRIMARY KEY,
  markedAt INTEGER NOT NULL
);

-- A session's transcript whole, as one R2 object (program#390): assembled from its parts on the
-- Account's queue a fixed window at a time (src/transcript/transcript-ops.ts stepWhole), an R2
-- multipart upload when it's longer than one window, so a download is one R2 get however long the
-- transcript is.
CREATE TABLE TranscriptWhole (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  -- The bytes it holds: the transcript's from keptFrom to upTo, as they were when it was asked for.
  keptFrom INTEGER NOT NULL,
  upTo INTEGER NOT NULL,
  objectKey TEXT NOT NULL,
  -- The multipart upload, once its first part is put; null for one put.
  uploadId TEXT,
  -- Bytes put so far, from keptFrom, and each part's etag in order (JSON).
  done INTEGER NOT NULL DEFAULT 0,
  etags TEXT NOT NULL DEFAULT '[]',
  askedAt INTEGER NOT NULL,
  -- When it was complete; null while it's assembled.
  readyAt INTEGER,
  -- Why it couldn't be: a part gone from R2 under it. Asking again starts over.
  failed TEXT,
  PRIMARY KEY (accountId, session)
) WITHOUT ROWID;

-- The assembly's wake mark: a row while the one transcript/whole message is queued.
CREATE TABLE TranscriptWholeMark (
  accountId INTEGER PRIMARY KEY,
  markedAt INTEGER NOT NULL
);

-- A transcript's last few bytes as stored (githost's wiki, How-a-leaked-githost-token-is-stopped): the
-- next append is scanned with them, so a credential split across two appends is still found.
-- `endsAt` is the offset they end at: an append that starts anywhere else scans alone.
CREATE TABLE TranscriptTail (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  endsAt INTEGER NOT NULL,
  tail BLOB NOT NULL,
  PRIMARY KEY (accountId, session)
) WITHOUT ROWID;
