-- Who wrote something on GitHub, before it was copied here (githost#605): `github:<their id there>:<their
-- login then>` (issues/outside.ts), beside an account id of 0, which is nobody's. They have no account here
-- for it, and none is ever guessed. Null for everything written here.
ALTER TABLE issues ADD COLUMN author_outside TEXT;
ALTER TABLE issues ADD COLUMN closed_by_outside TEXT;
ALTER TABLE issue_comments ADD COLUMN author_outside TEXT;
ALTER TABLE issue_events ADD COLUMN actor_outside TEXT;
ALTER TABLE milestones ADD COLUMN creator_outside TEXT;
-- GitHub's own id for a comment copied from there. Unique, so a copy that stopped and goes on can't make
-- one twice. An issue and a milestone keep their number, which says the same.
ALTER TABLE issue_comments ADD COLUMN github_id INTEGER;
CREATE UNIQUE INDEX issue_comments_github ON issue_comments (github_id) WHERE github_id IS NOT NULL;
