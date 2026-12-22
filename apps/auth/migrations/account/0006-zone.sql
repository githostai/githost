-- The IANA name of the time zone the person's browser was last in as they opened a page, as the browser gave it
-- (githost#864). What starts for them on githost's machines keeps its time by it. NULL: no page has said yet.
ALTER TABLE Account ADD COLUMN zone TEXT CHECK (zone IS NULL OR type = 'User');
