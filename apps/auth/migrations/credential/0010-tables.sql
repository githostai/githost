-- The credential aspect of the Account Domain (src/credential/): personal access tokens (kind
-- 'p') and web sessions (kind 's'). The secret is never stored: hash is its SHA-256, hex.
CREATE TABLE Token (
  accountId INTEGER NOT NULL,
  tokenId TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('p', 's')),
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  -- 1: the account's whole reach (sessions, classic tokens); 0: narrowed by the columns below.
  full INTEGER NOT NULL CHECK (full IN (0, 1)),
  permissions TEXT NOT NULL,
  repositories TEXT NOT NULL,
  refs TEXT,
  paths TEXT,
  expiresAt INTEGER,
  lastUsedAt INTEGER,
  revokedAt INTEGER,
  createdAt INTEGER NOT NULL,
  -- A session's: the personal token whose sign-in opened it (rotating that token ends it); null
  -- for a session sign-in opened, and for every token.
  openedBy TEXT,
  -- Who made a personal token (rev-authority A2b): the person or agent whose call minted it (a new
  -- agent's first token: its creator; a restore's: who restored it). A member who leaves an
  -- organization loses the tokens they made for its agents, found by this. Null for a session, for
  -- a token from before this was kept, and for one made with no principal (the administrator's).
  madeBy INTEGER,
  -- The organization whose agents a fine-grained token manages ("agents: write"); NULL: none.
  agentsOrg INTEGER,
  -- What whoever made a personal token presented: 'signed-in', 'token' (or a session a token opened),
  -- 'session' (an agent's) or 'connector'. So a person deciding whether a token belongs can tell one
  -- made with a token from one its maker signed in to make. Null where madeBy is, and for a token
  -- from before this was kept.
  madeWith TEXT,
  -- Whether a personal token is its person's own hands: 1 for gh's device flow, approved by the person
  -- at their own terminal, whose acts are shown as the person's alone. 0 for any other, whose acts a
  -- person makes through it are shown as its name's, "mona via agent-programs" (githost#112).
  ownHands INTEGER NOT NULL DEFAULT 0,
  -- A personal token's app id, as GitHub's performed_via_github_app names the program a person acts
  -- through (githost#112): random (lib's newTokenAppId), so it derives from nothing anyone else is
  -- shown, and kept by a rotation. The record keeps it beside each act; GET /apps/{slug} finds the
  -- token by it. Null for sessions.
  appId INTEGER,
  PRIMARY KEY (accountId, tokenId)
) STRICT;

CREATE INDEX TokenOpenedBy ON Token (accountId, openedBy) WHERE openedBy IS NOT NULL;

-- Retention (docs/RETENTION.md): ended personal tokens go 90 days after they ended, oldest first.
CREATE INDEX TokenEnded ON Token (min(coalesce(revokedAt, expiresAt), coalesce(expiresAt, revokedAt))) WHERE kind = 'p';

CREATE INDEX TokenMadeBy ON Token (accountId, madeBy) WHERE madeBy IS NOT NULL;

CREATE INDEX TokenApp ON Token (appId) WHERE appId IS NOT NULL;

-- The audit log's entries for personal tokens (@githost/lib/audit): who made one for this account,
-- with everything it may reach, and who revoked it. A token is named by its id, never its value or
-- its name (free text). Sessions aren't tokens here: a sign-in is recorded on its own. A token
-- made or revoked with no act in force fails. Its last use moving writes nothing.
CREATE TRIGGER audit_token_ai AFTER INSERT ON Token WHEN new.kind = 'p' BEGIN
  INSERT INTO audit_entry SELECT 'token', 'account', new.accountId, 'account', new.accountId, NULL,
    json_object('token', new.tokenId, 'full', json(CASE new.full WHEN 1 THEN 'true' ELSE 'false' END),
      'permissions', json(new.permissions), 'repositories', json(new.repositories),
      'refs', json(new.refs), 'paths', json(new.paths), 'expiresAt', new.expiresAt,
      'madeBy', new.madeBy, 'agentsOrg', new.agentsOrg);
END;

CREATE TRIGGER audit_token_revoked AFTER UPDATE OF revokedAt ON Token
  WHEN new.kind = 'p' AND old.revokedAt IS NULL AND new.revokedAt IS NOT NULL BEGIN
  INSERT INTO audit_entry SELECT 'token', 'account', new.accountId, 'account', new.accountId,
    json_object('token', old.tokenId, 'full', json(CASE old.full WHEN 1 THEN 'true' ELSE 'false' END),
      'permissions', json(old.permissions), 'repositories', json(old.repositories),
      'refs', json(old.refs), 'paths', json(old.paths), 'expiresAt', old.expiresAt,
      'madeBy', old.madeBy, 'agentsOrg', old.agentsOrg),
    NULL;
END;

-- The retention pass's wake mark (one row per account at most): when ended tokens are next due to
-- go, and the generation of the one message that will come for them. A cause sets an earlier due
-- time with a new generation and enqueues; a message whose generation isn't the row's is stale.
CREATE TABLE CredentialRetention (
  accountId INTEGER PRIMARY KEY NOT NULL,
  dueAt INTEGER NOT NULL,
  generation INTEGER NOT NULL
) STRICT;

-- An agent's session tokens (kind 'a', `gha_`): minted by the credential aspect for the runner that
-- holds the session (GET /session/token), an hour each. Kept apart from Token: a session token
-- stands for its session, and verifies only while that session isn't ended (src/session/). The
-- secret is never stored: hash is its SHA-256, hex. Expired ones go a few at a time, as tokens are
-- minted.
CREATE TABLE SessionToken (
  accountId INTEGER NOT NULL,
  hash TEXT NOT NULL,
  session TEXT NOT NULL,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  PRIMARY KEY (accountId, hash)
) STRICT;

CREATE UNIQUE INDEX SessionTokenHash ON SessionToken (hash);

CREATE INDEX SessionTokenExpires ON SessionToken (accountId, expiresAt);

-- The agents a personal token of this account made, or issued a token for, so they can be found once
-- it's revoked: revoking it leaves them working. A session a token opened counts as that token.
-- Agents made before this table have no row.
CREATE TABLE TokenAgent (
  tokenId TEXT NOT NULL,
  agentId INTEGER NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (tokenId, agentId)
) STRICT, WITHOUT ROWID;

-- Which tokens made an agent, or gave it one: whether one of them was revoked since.
CREATE INDEX TokenAgentByAgent ON TokenAgent (agentId);

-- The runners a personal token of this account registered, for this person or an organization, so they
-- can be found once it's revoked: revoking it leaves them working. A session a token opened counts as
-- that token. Runners registered before this table have no row.
CREATE TABLE TokenRunner (
  tokenId TEXT NOT NULL,
  ownerId INTEGER NOT NULL,
  runnerId TEXT NOT NULL,
  -- As it was registered: a runner isn't renamed.
  name TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (tokenId, runnerId)
) STRICT, WITHOUT ROWID;

-- The warning before agents' tokens run out, and carrying them on (src/credential/ending-ops.ts).
-- At an agent: when it next looks at its tokens' end, one wake at a time. An earlier time takes a new
-- generation, so the message queued for the later one does nothing. toldEnd: the end its person has
-- in their list; null: it isn't there.
CREATE TABLE TokenEndingWake (
  accountId INTEGER PRIMARY KEY NOT NULL,
  dueAt INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  toldEnd INTEGER
) STRICT;

-- At the person an agent answers to: the agents whose last token ends at endsAt, as each said a week
-- before ('week') and the day before ('day'). One row an agent, replaced by what it says next, gone
-- when it says its tokens end at another time or is carried on, and kept 90 days after they end: those
-- are paused, and can go on. chain: the agents above it, as JSON. told: 1 once a notice counted it.
-- usedAt: when its tokens were last used; null: never. until: its person pressed to carry it on until
-- then, and the queue hasn't yet. refused: what its Account said when it couldn't be.
CREATE TABLE EndingAgent (
  agentId INTEGER PRIMARY KEY NOT NULL,
  login TEXT NOT NULL,
  chain TEXT NOT NULL,
  endsAt INTEGER NOT NULL,
  warning TEXT NOT NULL,
  madeAt INTEGER NOT NULL,
  usedAt INTEGER,
  told INTEGER NOT NULL,
  until INTEGER,
  refused TEXT
) STRICT;

CREATE INDEX EndingAgentByEnd ON EndingAgent (endsAt, warning, told);

CREATE INDEX EndingAgentCarried ON EndingAgent (agentId) WHERE until IS NOT NULL;

-- An agent's session in its container's browser (docs/api/runners.md): the one-time sign-in codes its
-- session's token asks for (kind 'b', `ghb_`, 60 s, used once), and the browser sessions they open
-- (kind 'w', `ghw_`, the page cookie, at most 12 hours). Each stands for its session and verifies
-- only while that session runs (src/credential/browser-ops.ts). The secret is never stored: hash is
-- its SHA-256, hex. A code's next is the page its sign-in goes on to; a browser session's is null.
-- Expired rows go a few at a time, as new ones are made.
CREATE TABLE BrowserCode (
  accountId INTEGER NOT NULL,
  hash TEXT NOT NULL,
  session TEXT NOT NULL,
  next TEXT,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  -- An agent's browser signed in with the agent's own token, not a session's (docs/api/runners.md, "An
  -- agent's own browser"). `token` names that token, and `grantVersion` the agent's grant version when its
  -- code was made, which the browser session it opens keeps: a page verifies only while that token is
  -- live and that version stands, so revoking or rotating the token, a narrower grant or a stop ends the
  -- browser at its next page. Both null for a code or browser session a session made, and for a person's.
  token TEXT,
  grantVersion INTEGER,
  PRIMARY KEY (accountId, hash)
) STRICT, WITHOUT ROWID;

CREATE INDEX BrowserCodeExpires ON BrowserCode (accountId, expiresAt);

CREATE TABLE BrowserSession (
  accountId INTEGER NOT NULL,
  hash TEXT NOT NULL,
  session TEXT NOT NULL,
  next TEXT,
  createdAt INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL,
  token TEXT,
  grantVersion INTEGER,
  PRIMARY KEY (accountId, hash)
) STRICT, WITHOUT ROWID;

CREATE INDEX BrowserSessionExpires ON BrowserSession (accountId, expiresAt);
