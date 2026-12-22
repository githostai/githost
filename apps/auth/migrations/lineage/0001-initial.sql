-- What each thing a person made was made from, for the day one of those is found leaked: the browser it was
-- made in, by its session's id, and everything above that. A row for each, all the way up, so one look finds
-- all that came from a leaked one, and nothing is lost as the rows between are deleted. `id` is a token, a
-- connected app's connection or its code, a codespace, or a web session signed in with a way to sign in that
-- was itself added from something. Only a leak follows it: an ordinary revoke ends what a token made by its
-- madeWithId alone, so a person who retires an old token keeps what they made since in browsers of their own.
CREATE TABLE MadeFrom (
  ancestor TEXT NOT NULL,
  id TEXT NOT NULL,
  PRIMARY KEY (ancestor, id)
) STRICT, WITHOUT ROWID;
CREATE INDEX MadeFromId ON MadeFrom (id);

-- A thing's rows go with it. What was made from it has its own.
CREATE TRIGGER made_from_token_gone AFTER DELETE ON Token BEGIN
  DELETE FROM MadeFrom WHERE id = old.tokenId;
END;
CREATE TRIGGER made_from_app_gone AFTER DELETE ON ConnectorGrant BEGIN
  DELETE FROM MadeFrom WHERE id = old.id;
END;
CREATE TRIGGER made_from_code_gone AFTER DELETE ON ConnectorCode BEGIN
  DELETE FROM MadeFrom WHERE id = old.hash;
END;
CREATE TRIGGER made_from_codespace_gone AFTER DELETE ON Codespace BEGIN
  DELETE FROM MadeFrom WHERE id = old.id;
END;

-- The tokens, connections and web sessions of this account found where they leaked. Kept for good: a way to
-- sign in added from one can be tried years after the token's own row is deleted.
CREATE TABLE Leaked (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

-- Those found before this, from this account's own log. A web session's end isn't in it.
INSERT OR IGNORE INTO Leaked (id, at)
SELECT coalesce(json_extract(entry, '$.before.token'), json_extract(entry, '$.before.app')),
  json_extract(entry, '$.at')
FROM audit_log
WHERE json_extract(entry, '$.from.why') = 'credential-leaked'
  AND coalesce(json_extract(entry, '$.before.token'), json_extract(entry, '$.before.app')) IS NOT NULL
  AND json_extract(entry, '$.at') IS NOT NULL;

-- When this began. A browser signed in before then has no rows, and might have come by a way to sign in that a
-- leaked token added, so a leak ends it too. An hour past now: a deploy leaves an auth that writes none running
-- for some minutes.
CREATE TABLE MadeFromBegan (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  at INTEGER NOT NULL
) STRICT;
INSERT INTO MadeFromBegan (k, at) VALUES (1, CAST(unixepoch('subsec') * 1000 AS INTEGER) + 3600000);
