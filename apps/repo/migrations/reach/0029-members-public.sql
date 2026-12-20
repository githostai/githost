-- Whether a membership shows to strangers (GitHub's public membership): only that member sets it, and
-- it's private until they do, so every row before this is private. An agent's never is: an
-- organization's members are people (reach-ops.ts setPublic). The public ones are read through their
-- own indexes, by id and by role and id as the members list pages them, never by reading the private
-- ones; each covers what the read answers.
ALTER TABLE members ADD COLUMN public INTEGER NOT NULL DEFAULT 0 CHECK (public IN (0, 1));

CREATE INDEX members_public ON members (account_id, role) WHERE public = 1;

CREATE INDEX members_public_by_role ON members (role, account_id) WHERE public = 1;

-- The public members' totals by role, the list's `total` for those outside, kept by triggers as
-- reach_counts keeps everyone's: one row read, never a COUNT(*). A role's change moves a public
-- member's count with it; a write that changes neither touches no count.
CREATE TABLE public_counts (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  owner INTEGER NOT NULL,
  member INTEGER NOT NULL
);

INSERT INTO public_counts (id, owner, member) VALUES (1, 0, 0);

CREATE TRIGGER public_counts_ai AFTER INSERT ON members WHEN new.public = 1 BEGIN
  UPDATE public_counts SET owner = owner + (new.role = 'owner'), member = member + (new.role = 'member')
    WHERE id = 1;
END;

CREATE TRIGGER public_counts_ad AFTER DELETE ON members WHEN old.public = 1 BEGIN
  UPDATE public_counts SET owner = owner - (old.role = 'owner'), member = member - (old.role = 'member')
    WHERE id = 1;
END;

CREATE TRIGGER public_counts_au AFTER UPDATE OF public, role ON members
  WHEN old.public <> new.public OR (new.public = 1 AND old.role <> new.role) BEGIN
  UPDATE public_counts SET
    owner = owner - (old.public = 1 AND old.role = 'owner') + (new.public = 1 AND new.role = 'owner'),
    member = member - (old.public = 1 AND old.role = 'member') + (new.public = 1 AND new.role = 'member')
    WHERE id = 1;
END;
