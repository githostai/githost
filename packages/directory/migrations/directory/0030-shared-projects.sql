-- What somebody's own Projects page shows as shared with them: the owners who gave them a role by name, and the last few
-- of each one's Projects that did.
--
-- made: they have the role from making the Project, so nobody shared it with them. The Project says so when it tells
-- whom it names. Those told before this are worked out here: a maker's role was given within moments of the Project's
-- being numbered.
ALTER TABLE project_people ADD COLUMN made INTEGER NOT NULL DEFAULT 0 CHECK (made IN (0, 1));

UPDATE project_people SET made = 1 WHERE EXISTS (
  SELECT 1 FROM projects p WHERE p.id = project_people.project_id
    AND project_people.given_at BETWEEN p.created_at AND p.created_at + 30000
);

-- From one owner to the next, and each owner's newest, in a row apiece however many Projects name the account.
CREATE INDEX project_people_shared ON project_people (account_id, owner_id, given_at, project_id) WHERE made = 0;
