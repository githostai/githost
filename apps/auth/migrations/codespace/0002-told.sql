-- Codespace, version 2: whether its person may still use codespaces on its repository, what the
-- repository's organization is told of it, and which of that organization's secrets it was given.

-- Since when they may not (GET /codespaces/use, asked of the repository's owner); null while they may.
ALTER TABLE Codespace ADD COLUMN accessEndedAt INTEGER;
-- The names of the repository's organization's secrets it has been given, as JSON.
ALTER TABLE Codespace ADD COLUMN orgSecrets TEXT NOT NULL DEFAULT '[]' CHECK (json_type(orgSecrets) = 'array');
-- Another owner never learns the names of the last one's.
CREATE TRIGGER CodespaceMoved AFTER UPDATE OF repoOwnerId ON Codespace
WHEN old.repoOwnerId IS NOT new.repoOwnerId AND new.orgSecrets <> '[]' BEGIN
  UPDATE Codespace SET orgSecrets = '[]' WHERE id = new.id;
END;

-- What the repository's owner is still to hear of each (codespace-actor.ts): `due` counts the changes
-- since they last heard, and `toldId` is whose Tenant has it on its list. A codespace's row goes when
-- it's deleted; this one stays until that Tenant has heard.
CREATE TABLE CodespaceTold (
  id TEXT PRIMARY KEY NOT NULL,
  toldId INTEGER,
  due INTEGER NOT NULL
) STRICT;
CREATE INDEX CodespaceToldDue ON CodespaceTold (id) WHERE due > 0;
INSERT INTO CodespaceTold (id, due) SELECT id, 1 FROM Codespace WHERE repoOwnerId IS NOT NULL;
CREATE TRIGGER CodespaceToldInsert AFTER INSERT ON Codespace WHEN new.repoOwnerId IS NOT NULL BEGIN
  INSERT INTO CodespaceTold (id, due) VALUES (new.id, 1) ON CONFLICT DO UPDATE SET due = due + 1;
END;
CREATE TRIGGER CodespaceToldUpdate AFTER UPDATE OF seq ON Codespace
WHEN old.seq <> new.seq AND new.repoOwnerId IS NOT NULL BEGIN
  INSERT INTO CodespaceTold (id, due) VALUES (new.id, 1) ON CONFLICT DO UPDATE SET due = due + 1;
END;
CREATE TRIGGER CodespaceToldDelete AFTER DELETE ON Codespace BEGIN
  UPDATE CodespaceTold SET due = due + 1 WHERE id = old.id;
END;
