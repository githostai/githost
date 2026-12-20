-- An account's web sessions, by when they end: the sweep of expired ones as a new one is made, and
-- ending all of them, read these and not every personal token the account keeps, ended ones too.
CREATE INDEX TokenSession ON Token (accountId, expiresAt) WHERE kind = 's';
