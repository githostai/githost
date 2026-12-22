-- Codespace, version 19: when it's next asked whether its person may still use it (githost/program#474), since
-- not everything that ends or gives back their access is told here: an hour after the last ask while it's up, a
-- day after while it isn't. Null on no repository. Those there now are asked within the hour, spread over it.
ALTER TABLE Codespace ADD COLUMN lookAt INTEGER;
-- When access that had ended came back: one that's down then is kept some days from there, however short it's kept.
ALTER TABLE Codespace ADD COLUMN backAt INTEGER;
CREATE INDEX CodespaceLook ON Codespace (lookAt) WHERE lookAt IS NOT NULL;
UPDATE Codespace SET lookAt = unixepoch() * 1000 + abs(random() % 3600000) WHERE repoId IS NOT NULL;
