-- At a person's object: what they asked to start and how far the start got (src/proposal/). A row is a
-- proposal until its person presses Start (plan is set), then the start itself. Each goes when it expires.
CREATE TABLE Proposal (
  accountId INTEGER NOT NULL,
  id TEXT NOT NULL,
  -- The person's own words, never changed by githost.
  words TEXT NOT NULL,
  -- What Claude made of them, where a chat wrote this; never shown as the person's.
  understood TEXT,
  -- {owner, name, visibility}, the lead's name and its budget in micro-dollars; null: the page fills it in.
  repository TEXT,
  lead TEXT,
  budget INTEGER,
  -- The connected client that wrote it; null: the page.
  client TEXT,
  version INTEGER NOT NULL,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  -- What the press showed (Proposal.Plan, JSON), when, and what has been made of it (Proposal.Made, JSON).
  plan TEXT,
  pressedAt INTEGER,
  made TEXT NOT NULL DEFAULT '{}',
  doneAt INTEGER,
  -- The one request taking its steps now, and until when it may.
  hold TEXT,
  heldUntil INTEGER,
  PRIMARY KEY (accountId, id)
) STRICT;
CREATE INDEX ProposalExpires ON Proposal (accountId, expiresAt);
