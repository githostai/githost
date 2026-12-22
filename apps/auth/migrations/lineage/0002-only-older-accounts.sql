-- An account made since has no browser from before any kept its line, so it needs no time for that: with one, a
-- leak would sign its person's own browsers from its first hour out too. An account nobody was signed in to as
-- this came is the same. An account made between the two that somebody is signed in to keeps its hour, which
-- matters only until those browsers' seven days are over.
DELETE FROM MadeFromBegan
WHERE NOT EXISTS (SELECT 1 FROM Token WHERE kind = 's' AND openedBy IS NULL);
