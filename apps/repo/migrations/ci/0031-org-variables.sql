-- The organization's Actions variables a run reads as `vars`, read when it was planned: {"NAME": value}
-- as JSON, at most 256 KB with the repository's own. Its file naming no `vars`, none.
ALTER TABLE ci_plans ADD COLUMN org_vars TEXT NOT NULL DEFAULT '{}';
