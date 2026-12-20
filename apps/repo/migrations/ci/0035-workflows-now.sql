-- The workflows that ask to be started by something, and those that are off: what reading the
-- default branch and planning a dispatch need, never a workflow whose file is gone, which nothing
-- removes.
CREATE INDEX ci_workflows_asking ON ci_workflows (path) WHERE asks != '[]';
CREATE INDEX ci_workflows_off ON ci_workflows (path) WHERE state != 'active';
