-- A pull request's page says who last renamed the issue it's for (issues-asked.ts): the newest of an issue's renames,
-- found without reading its other events.
CREATE INDEX issue_events_renamed ON issue_events (number, event_id) WHERE event = 'renamed';
