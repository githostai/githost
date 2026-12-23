-- The agent that made a Project, by account id (githost/githost#885), null where a person did: a list says it
-- beside the Project. The Project itself says it (apps/repo's ProjectVal.creator) and tells it with the rest of its
-- listing, so one made before this says it once it's next used, and a person's is never told apart from one
-- that hasn't yet.
ALTER TABLE projects ADD COLUMN maker_id INTEGER;

ALTER TABLE deleted_projects ADD COLUMN maker_id INTEGER;
