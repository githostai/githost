-- Issues are never files, so a status names one by its number alone.
DROP INDEX said_path;
ALTER TABLE said DROP COLUMN issue_path;
