-- What a Project's newest status update says, for the lists of Projects (githost/githost#341): its
-- status, and the date it's working to. The Project's object writes them (src/projects.ts setStatus)
-- when its newest update is posted, edited or deleted; null for none, or for one that gives neither.
ALTER TABLE projects ADD COLUMN status TEXT
  CHECK (status IN ('ON_TRACK', 'AT_RISK', 'OFF_TRACK', 'INACTIVE', 'COMPLETE'));
ALTER TABLE projects ADD COLUMN target_date TEXT;
