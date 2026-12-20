-- A Project is no longer a folder's board, so it keeps no folder.
ALTER TABLE project DROP COLUMN folder;
