-- This database's tables as they stood at a017f5318, made in one step: files 0001–0007 folded into one
-- (githost/githost#377). It keeps the last file's name, so a database that ran those files runs nothing,
-- and the schema guard (packages/directory/src/d1.ts `write`) looks for this name. The next change is
-- the next number, in a file of its own.

-- auth's D1 `signin` (system-design.md, Storage): sign-in's lookups, bound only by auth's service
-- scope. External identities linked to people, the instance's sign-in settings, invitations, and
-- the site-administrator list (a copy for listing; each Account's row is the authority).
-- Accounts are named by id, never by login, so a rename changes nothing here.

CREATE TABLE identities (
  provider TEXT NOT NULL,
  -- Who vouches for the subject: the OIDC issuer, or GitHub's web origin. A subject means nothing
  -- without it (an operator who points a provider elsewhere must not sign anyone in as old ids).
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  account_id INTEGER NOT NULL,
  -- The provider's verified email when last seen, lowercased; null when it sent none.
  email TEXT,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  PRIMARY KEY (provider, issuer, subject)
) STRICT;

-- One row per setting (join policy, instance name, the first-administrator claim), JSON values.
CREATE TABLE settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
) STRICT;

CREATE TABLE invites (
  -- Lowercased.
  email TEXT PRIMARY KEY NOT NULL,
  invited_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  used_by INTEGER,
  used_at INTEGER
) STRICT;

-- Site administrators, for listing them; an administrator check reads the person's Account row.
CREATE TABLE admins (
  account_id INTEGER PRIMARY KEY NOT NULL,
  since INTEGER NOT NULL
) STRICT;

-- A batch's preconditions (@githost/directory/d1 `refuse`): inserting a reason fails its named
-- CHECK, which rolls the whole batch back and names why. Nothing is ever stored here.
CREATE TABLE refusals (
  reason TEXT NOT NULL,
  CONSTRAINT refused_upgrading CHECK (reason != 'upgrading'),
  CONSTRAINT refused_claimed CHECK (reason != 'claimed'),
  CONSTRAINT refused_admission CHECK (reason != 'admission'),
  CONSTRAINT refused_stale CHECK (reason != 'stale')
);

-- A join in progress, by identity: the key its directory claim carries (createAccount's joinKey),
-- so the next join by the same identity takes over a login a stopped join claimed. Made by the
-- join's first batch, kept while the join is unfinished, and deleted with the identity's link.

CREATE TABLE joins (
  provider TEXT NOT NULL,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  -- Random, base64url: it names nothing about the person.
  join_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, issuer, subject)
) STRICT;

-- One-time sign-in links (src/signin/): an administrator issues one for an existing person's
-- account (POST /service/signin/links); whoever follows it and continues with a provider has that
-- identity linked to the account and is signed in, whatever the join policy. Only the code's hash
-- is kept, and at most one link per account: issuing again replaces it, so the table holds at most
-- one row per person.
CREATE TABLE links (
  hash TEXT PRIMARY KEY NOT NULL,
  account_id INTEGER NOT NULL UNIQUE,
  created_by INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

-- Device grants (src/device/): gh's device flow. A client asks for a code (POST /login/device/code),
-- a signed-in person approves it on /login/device, and the client's poll (POST
-- /login/oauth/access_token) takes the token once. Keyed by the user code the person types; only
-- the device code's secret half's SHA-256 is kept, and the token is kept sealed until it's taken.
-- Where the code was asked from is kept so the approval page can show it (against code phishing).
-- Expired rows are deleted, a bounded page at a time, by each new grant and the sweep cron.
CREATE TABLE device_grants (
  user_code TEXT PRIMARY KEY NOT NULL,
  secret_hash TEXT NOT NULL,
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  requested_ip TEXT NOT NULL,
  requested_place TEXT NOT NULL,
  requested_agent TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  interval_s INTEGER NOT NULL,
  polled_at INTEGER,
  state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied')),
  account_id INTEGER,
  sealed_token TEXT
) STRICT;

-- Where the comparison of two role rules has got to (src/role-compare/): one row, its place among the
-- accounts (and within that account's Tenant), and what it has counted. `run` goes up to start over.
-- It goes with the comparison, once the new rule decides.
CREATE TABLE role_compare (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  run INTEGER NOT NULL,
  account_id INTEGER NOT NULL DEFAULT 0,
  agent_id INTEGER NOT NULL DEFAULT 0,
  repo_id INTEGER NOT NULL DEFAULT 0,
  misses INTEGER NOT NULL DEFAULT 0,
  tenants INTEGER NOT NULL DEFAULT 0,
  unanswered INTEGER NOT NULL DEFAULT 0,
  pairs INTEGER NOT NULL DEFAULT 0,
  roles INTEGER NOT NULL DEFAULT 0,
  reviews INTEGER NOT NULL DEFAULT 0,
  limits INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER
, gains INTEGER NOT NULL DEFAULT 0, listed INTEGER NOT NULL DEFAULT 0, slowest_ms INTEGER NOT NULL DEFAULT 0) STRICT;

-- Which account a code for adding a computer belongs to (src/join/): a computer knows only the code, and
-- something has to say whose object to ask. It decides nothing. Inserted only, never replaced, and gone once
-- a computer answers, its page says no, or it runs out (the sweep cron).
CREATE TABLE computer_joins (
  -- SHA-256, hex.
  code_hash TEXT PRIMARY KEY NOT NULL,
  account_id INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX identities_account ON identities (account_id);

CREATE INDEX identities_email ON identities (email) WHERE email IS NOT NULL;

-- The sweep takes the oldest first.
CREATE INDEX joins_created ON joins (created_at);

CREATE INDEX device_grants_expiry ON device_grants (expires_at);

CREATE INDEX computer_joins_expiry ON computer_joins (expires_at);

-- What a new database starts with.
INSERT INTO role_compare (one, run, account_id, agent_id, repo_id, misses, tenants, unanswered, pairs, roles, reviews, limits, done_at, gains, listed, slowest_ms) VALUES (1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 0, 0, 0);
