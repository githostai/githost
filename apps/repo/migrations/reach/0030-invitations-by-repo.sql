-- A repository's invitations by its id: a repository's removal (views-ops.ts repoGone, directory-sql.ts
-- removeRepo) finds and deletes its own down this index rather than reading every invitation the
-- Tenant keeps, lapsed ones too. An organization's have no repository, and no entry.
CREATE INDEX invitations_repo ON invitations (repo_id) WHERE repo_id IS NOT NULL;
