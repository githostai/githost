-- The deployments aspect, version 2: an environment's deployments that stand as its success, which
-- auto_inactive marks inactive when a newer one succeeds. Each success marks those before it, so the
-- index holds a few an environment, however many deployments it has had.
CREATE INDEX deployments_succeeded ON deployments (environment, deployment_id)
  WHERE state = 'success' AND transient = 0;
