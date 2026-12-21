-- At a person's object: how their browser is let into a port of an agent's machine (src/port/). Both rows
-- hang from the web session it was asked with, by its token's id, and count only while that session does,
-- so signing out ends every page it opened.

-- A one-use code on its way from githost's page to the port's own address. Gone when used, or a minute on.
CREATE TABLE PortCode (
  hash TEXT PRIMARY KEY NOT NULL,
  tokenId TEXT NOT NULL,
  agentId INTEGER NOT NULL,
  port INTEGER NOT NULL,
  -- The SHA-256 of the state only the asking browser's cookie at that address holds.
  state TEXT NOT NULL,
  -- Where on that address the person was going.
  path TEXT NOT NULL,
  expiresAt INTEGER NOT NULL
) STRICT;

-- What the browser keeps, at that one address: one port of one machine.
CREATE TABLE PortPass (
  hash TEXT PRIMARY KEY NOT NULL,
  tokenId TEXT NOT NULL,
  agentId INTEGER NOT NULL,
  port INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL
) STRICT;

CREATE INDEX PortPassByExpiry ON PortPass (expiresAt);
