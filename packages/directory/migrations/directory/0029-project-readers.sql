-- Whom a list shows a private Project to, besides its organization's owners. The Project decides who may
-- open it (apps/repo's projects-ops.ts roleOf) and tells the directory what that rests on, with the rest of its
-- row: whether its base role lets the organization's members read it, and whom it gives a role by name.
-- Its teams are here already (0023-project-teams.sql).
--
-- NULL where a Project hasn't told it yet: a list then leaves it out for a member, whom it may not be for.
ALTER TABLE projects ADD COLUMN members_read INTEGER CHECK (members_read IN (0, 1));

-- given_at is when the Project gave the role, by its own clock, never when it told of it: a role given
-- before somebody last left the organization counts no more. Whoever is let in again is given it again.
CREATE TABLE project_people (
  account_id INTEGER NOT NULL,
  owner_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  given_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, owner_id, project_id)
) WITHOUT ROWID;

CREATE INDEX project_people_project ON project_people (project_id);

-- How many of an owner's Projects every member sees, and how many of those are closed: the public ones and
-- those whose base role lets members read. No Project has told its base role yet, so the public ones for now.
ALTER TABLE project_counts ADD COLUMN members INTEGER NOT NULL DEFAULT 0;

ALTER TABLE project_counts ADD COLUMN members_closed INTEGER NOT NULL DEFAULT 0;

UPDATE project_counts SET members = public, members_closed = public_closed;

DROP TRIGGER project_counts_insert;

DROP TRIGGER project_counts_delete;

DROP TRIGGER project_counts_update;

-- `members_read IS 1`, never `= 1`: NULL would make the sum NULL.
CREATE TRIGGER project_counts_insert AFTER INSERT ON projects
BEGIN
  INSERT INTO project_counts (owner_id, n, closed, public, public_closed, members, members_closed)
    VALUES (NEW.owner_id, 1, NEW.closed, NEW.public, NEW.public * NEW.closed,
      (NEW.public = 1 OR NEW.members_read IS 1), (NEW.public = 1 OR NEW.members_read IS 1) * NEW.closed)
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1, closed = closed + NEW.closed,
      public = public + NEW.public, public_closed = public_closed + NEW.public * NEW.closed,
      members = members + (NEW.public = 1 OR NEW.members_read IS 1),
      members_closed = members_closed + (NEW.public = 1 OR NEW.members_read IS 1) * NEW.closed;
END;

CREATE TRIGGER project_counts_delete AFTER DELETE ON projects
BEGIN
  UPDATE project_counts SET n = n - 1, closed = closed - OLD.closed, public = public - OLD.public,
    public_closed = public_closed - OLD.public * OLD.closed,
    members = members - (OLD.public = 1 OR OLD.members_read IS 1),
    members_closed = members_closed - (OLD.public = 1 OR OLD.members_read IS 1) * OLD.closed
    WHERE owner_id = OLD.owner_id;
END;

-- Closing, reopening, making public or private, opening or closing to members, or moving to another owner:
-- out of the old row's counts, into the new one's.
CREATE TRIGGER project_counts_update AFTER UPDATE OF closed, public, members_read, owner_id ON projects
  WHEN OLD.closed != NEW.closed OR OLD.public != NEW.public OR OLD.members_read IS NOT NEW.members_read
    OR OLD.owner_id != NEW.owner_id
BEGIN
  UPDATE project_counts SET n = n - 1, closed = closed - OLD.closed, public = public - OLD.public,
    public_closed = public_closed - OLD.public * OLD.closed,
    members = members - (OLD.public = 1 OR OLD.members_read IS 1),
    members_closed = members_closed - (OLD.public = 1 OR OLD.members_read IS 1) * OLD.closed
    WHERE owner_id = OLD.owner_id;
  INSERT INTO project_counts (owner_id, n, closed, public, public_closed, members, members_closed)
    VALUES (NEW.owner_id, 1, NEW.closed, NEW.public, NEW.public * NEW.closed,
      (NEW.public = 1 OR NEW.members_read IS 1), (NEW.public = 1 OR NEW.members_read IS 1) * NEW.closed)
    ON CONFLICT (owner_id) DO UPDATE SET n = n + 1, closed = closed + NEW.closed,
      public = public + NEW.public, public_closed = public_closed + NEW.public * NEW.closed,
      members = members + (NEW.public = 1 OR NEW.members_read IS 1),
      members_closed = members_closed + (NEW.public = 1 OR NEW.members_read IS 1) * NEW.closed;
END;
