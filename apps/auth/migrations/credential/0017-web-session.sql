-- A web session as Settings › Sign-in methods lists it (githost#762), written once, when its browser
-- signs in, and gone with the row: the browser's user-agent, and the city and country the sign-in came
-- from, as Cloudflare says (never its address). Null on a personal token, and on a session from before
-- this was kept.
ALTER TABLE Token ADD COLUMN signInAgent TEXT;
ALTER TABLE Token ADD COLUMN signInPlace TEXT;
-- How it signed in, where no token opened it (openedBy says which did): the provider, the identity there
-- by its digest (as the audit log's sign-in-method has it), and 1 where they followed an administrator's
-- sign-in link. Null on a session a token opened, and from before this was kept.
ALTER TABLE Token ADD COLUMN signInProvider TEXT;
ALTER TABLE Token ADD COLUMN signInIdentity TEXT;
ALTER TABLE Token ADD COLUMN signInLink INTEGER NOT NULL DEFAULT 0;

-- An account's web sessions, newest first: those a person signed in to, and those a token opened, which
-- can be many more. Each list reads a page of its own.
CREATE INDEX TokenSignedIn ON Token (accountId, createdAt, tokenId) WHERE kind = 's' AND openedBy IS NULL;
CREATE INDEX TokenOpened ON Token (accountId, createdAt, tokenId) WHERE kind = 's' AND openedBy IS NOT NULL;
