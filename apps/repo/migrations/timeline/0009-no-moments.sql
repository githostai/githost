-- The moments of agents' sessions: the timeline and the listing read runs (timeline_run) in their
-- place, and 0008 carried across what was kept (githost#373). Its place in the Tenant's list is
-- after the listing's entries, since listing-run-cause/0002 reads this table on a new object.
DROP TABLE timeline_session;
