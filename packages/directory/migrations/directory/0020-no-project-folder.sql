-- A Project is no longer a folder's board, so the directory keeps no folder for it.
ALTER TABLE projects DROP COLUMN folder;
