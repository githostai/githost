-- An issue's comments and events are read in the order they happened, by issue_comments_timeline and
-- issue_events_timeline. Nothing reads them by id within an issue, so these two only cost a row each
-- time one is written.
DROP INDEX issue_comments_number;

DROP INDEX issue_events_number;
