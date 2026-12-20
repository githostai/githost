-- What else woke a session beside wokenFrom, as JSON {count, also}: how many waiting lines others
-- caused, and what the session names of the rest (at most Inbound.WAKE_ALSO). Null when one woke it.
ALTER TABLE Session ADD COLUMN wokenAlso TEXT;
