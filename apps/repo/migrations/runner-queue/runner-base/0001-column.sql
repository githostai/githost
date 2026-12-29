-- The base an agent's repository asks for in its devcontainer.json, apart from the image a start named (githost#1204):
-- each start that reads the file sets it or clears it. Until now `image` held both, and nearly every base came from a
-- file, so an agent's kept one moves here.
ALTER TABLE runner ADD COLUMN base TEXT;
UPDATE runner SET base = image, image = NULL WHERE kind = 'container' AND image LIKE 'devcontainers/%';
