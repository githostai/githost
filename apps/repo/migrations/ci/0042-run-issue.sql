-- The issue whose event started a run (githost#551): the run took its title, which is shown while the
-- issue is there, comes back with it, and is cleared once it's deleted for good. Null for a run no issue
-- started.
ALTER TABLE ci_runs ADD COLUMN issue INTEGER;
UPDATE ci_runs SET issue = (
  SELECT json_extract(d.body, '$.payload.issue.number') FROM ci_registrations g
  JOIN ci_dispatches d ON d.dispatch_id = g.dispatch_id
  WHERE g.run_id = ci_runs.run_id ORDER BY g.created_at LIMIT 1
) WHERE event IN ('issues', 'issue_comment');
CREATE INDEX ci_runs_issue ON ci_runs (issue) WHERE issue IS NOT NULL;
-- What dispatches keep of the issue's event, so its runs can be run again: its whole text, which goes
-- when the issue is deleted for good.
CREATE INDEX ci_dispatches_issue ON ci_dispatches (json_extract(body, '$.payload.issue.number'))
  WHERE json_extract(body, '$.payload.issue.number') IS NOT NULL;
