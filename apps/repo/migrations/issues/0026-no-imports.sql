-- No import record. issue_imports held which issue file each imported issue came from and how far its walk had
-- gone; issue_import_credits held, for each imported part, the commit it came from and how githost credited
-- it. Issue files are gone, so nothing imports or walks any more, and every part's author is on the part
-- itself: an account, or a placeholder named for whoever wrote it before githost.
DROP INDEX issue_import_credits_number;
DROP TABLE issue_import_credits;
DROP TABLE issue_imports;
