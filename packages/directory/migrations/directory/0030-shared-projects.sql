-- What somebody's own Projects page shows as shared with them: the owners who gave them a role by name, and the last few
-- of each one's Projects that did.
--
-- made: they have the role from making the Project, so nobody shared it with them. The Project says so when it tells
-- whom it names. Those told before this are worked out here: a maker's role is the first a Project gives, within moments
-- of its being numbered. The two times are two objects' clocks, so the role's may be the earlier by a little.
ALTER TABLE project_people ADD COLUMN made INTEGER NOT NULL DEFAULT 0 CHECK (made IN (0, 1));

UPDATE project_people SET made = 1 WHERE EXISTS (
  SELECT 1 FROM projects p WHERE p.id = project_people.project_id
    AND project_people.given_at BETWEEN p.created_at - 5000 AND p.created_at + 30000
) AND NOT EXISTS (
  SELECT 1 FROM project_people q
    WHERE q.project_id = project_people.project_id AND q.given_at < project_people.given_at
);

-- A deleted Project names nobody here until it's restored, and tells whom it names again.
DELETE FROM project_people WHERE project_id NOT IN (SELECT id FROM projects);

-- From one owner to the next, and each owner's newest, in a row apiece however many Projects name the account.
CREATE INDEX project_people_shared ON project_people (account_id, owner_id, given_at, project_id) WHERE made = 0;
