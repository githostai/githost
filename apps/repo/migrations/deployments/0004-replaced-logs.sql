-- The deployments aspect, version 4: a deployment's log_url is still its own once a newer one replaces
-- it. The inactive status that marks it replaced names no log, so log_url is now its newest status's
-- unless that one is inactive and names none: then it stays as it was. Those replaced already get
-- theirs back from their statuses here.
UPDATE deployments SET log_url = coalesce(
  (
    SELECT s.log_url FROM deployment_statuses s
    WHERE s.deployment_id = deployments.deployment_id AND (s.state <> 'inactive' OR s.log_url <> '')
    ORDER BY s.status_id DESC LIMIT 1
  ),
  ''
)
WHERE state = 'inactive' AND log_url = '';
