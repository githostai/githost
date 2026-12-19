-- The account aspect of the Account Domain (src/account/): the account itself, one row per object.
CREATE TABLE Account (
  accountId INTEGER PRIMARY KEY NOT NULL,
  login TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('User', 'Organization', 'Bot')),
  name TEXT NOT NULL,
  bio TEXT NOT NULL,
  siteAdmin INTEGER NOT NULL CHECK (siteAdmin IN (0, 1)),
  -- An agent's owner (a person or an organization), set at creation and never changed; null for
  -- people and organizations.
  ownerId INTEGER,
  createdAt INTEGER NOT NULL,
  revokedAt INTEGER,
  retiredAt INTEGER,
  -- A placeholder: an identity from before githost (an import's author, say), made an agent of its
  -- organization already retired, so history can name it. Never revived or empowered: every path that
  -- could is refused it by this flag, not only by its retirement (rev-auth, product-head's import).
  placeholder INTEGER NOT NULL DEFAULT 0 CHECK (placeholder IN (0, 1)),
  -- An agent, and only an agent, has an owner: the kind is checked here as well as in its type.
  CHECK ((type = 'Bot') = (ownerId IS NOT NULL))
) STRICT;
