-- A code or pass names its machine as the address does (lib's app-address.ts formatAppMachine): `m<agent id,
-- base 36>` for an agent's, or a person's own codespace by its name. The tables are made again, not filled: what
-- they hold lives a minute or a working day, a browser without its pass is sent to githost for another, and no
-- githost serving apps has held one yet (githost.ai serves none).
DROP TABLE PortCode;
DROP TABLE PortPass;

-- A one-use code on its way from githost's page to the port's own address. Gone when used, or a minute on.
CREATE TABLE PortCode (
  hash TEXT PRIMARY KEY NOT NULL,
  tokenId TEXT NOT NULL,
  machine TEXT NOT NULL,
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
  machine TEXT NOT NULL,
  port INTEGER NOT NULL,
  expiresAt INTEGER NOT NULL
) STRICT;

CREATE INDEX PortPassByExpiry ON PortPass (expiresAt);
