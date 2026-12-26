-- The deployments aspect, version 6: who sent a deployment's newest status (Deployments.Val `said`, githost#1110). The
-- address a deployment opens is that status's word, and its creator may be somebody else: a workflow's job carries
-- whoever set its run going, a re-run included, and anybody who may write can send a status of another's deployment.
-- The account that sent it, and whether it was a job (1) and not somebody through the API (0). Null before any status.
ALTER TABLE deployments ADD COLUMN said_by_id INTEGER;
ALTER TABLE deployments ADD COLUMN said_by_owner_id INTEGER;
ALTER TABLE deployments ADD COLUMN said_by_job INTEGER NOT NULL DEFAULT 0;
-- Which status they're of, by the deployment's count of them as it came. A release from before these columns counts a
-- status and leaves them as they were, so once the two differ they're of an older one, and nobody is named.
ALTER TABLE deployments ADD COLUMN said_statuses INTEGER NOT NULL DEFAULT 0;

-- Those there already: the newest status's account, and a job's where a job names the deployment as its own. One of
-- those that somebody also sent a status of through the API can't be told apart, and counts as the job's.
UPDATE deployments SET
  (said_by_id, said_by_owner_id) = (
    SELECT s.creator_id, s.creator_owner_id FROM deployment_statuses s
    WHERE s.deployment_id = deployments.deployment_id ORDER BY s.status_id DESC LIMIT 1
  ),
  said_by_job = deployment_id IN (SELECT deployment_id FROM ci_checks WHERE deployment_id IS NOT NULL),
  said_statuses = statuses
WHERE statuses > 0;
