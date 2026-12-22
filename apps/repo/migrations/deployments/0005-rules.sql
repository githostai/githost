-- The deployments aspect, version 5: what an environment asks of a job before it deploys there
-- (Deployments.Rules, githost#579): who approves it, how long it waits, and which branches and tags.
-- This is what none of them is.
ALTER TABLE environments ADD COLUMN rules TEXT NOT NULL
  DEFAULT '{"waitMinutes":0,"preventSelfReview":false,"reviewers":[],"refs":null}';

-- The audit log's entries for those rules (@githost/lib/audit): who changed who may approve a
-- deployment, with all of them before and after. A change made with no act in force fails. An
-- environment no rule was set for comes and goes unrecorded: any job may name one.
CREATE TRIGGER audit_environments_ai AFTER INSERT ON environments
WHEN new.rules <> '{"waitMinutes":0,"preventSelfReview":false,"reviewers":[],"refs":null}' BEGIN
  INSERT INTO audit_entry SELECT 'rule', NULL, NULL, 'repository', new.repo_id, NULL,
    json_object('environment', new.name, 'rule', json(new.rules));
END;

CREATE TRIGGER audit_environments_au AFTER UPDATE ON environments WHEN old.rules <> new.rules BEGIN
  INSERT INTO audit_entry SELECT 'rule', NULL, NULL, 'repository', new.repo_id,
    json_object('environment', old.name, 'rule', json(old.rules)),
    json_object('environment', new.name, 'rule', json(new.rules));
END;

CREATE TRIGGER audit_environments_ad AFTER DELETE ON environments
WHEN old.rules <> '{"waitMinutes":0,"preventSelfReview":false,"reviewers":[],"refs":null}' BEGIN
  INSERT INTO audit_entry SELECT 'rule', NULL, NULL, 'repository', old.repo_id,
    json_object('environment', old.name, 'rule', json(old.rules)), NULL;
END;
