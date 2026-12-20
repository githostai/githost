-- A run deleted (ci-delete-ops.ts). Its number is never another run's: a workflow keeps the highest
-- number of those deleted, and its next run is numbered past that and past the runs it still has.
ALTER TABLE ci_workflows ADD COLUMN deleted_number INTEGER NOT NULL DEFAULT 0;

-- The runs list's totals, for the run and each filter it was counted under (ci_run_counts).
CREATE TRIGGER ci_runs_deleted AFTER DELETE ON ci_runs BEGIN
  UPDATE ci_workflows SET deleted_number = MAX(deleted_number, old.run_number)
    WHERE workflow_id = old.workflow_id;
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = '' AND value = '';
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'workflow' AND value = CAST(old.workflow_id AS TEXT);
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'event' AND value = old.event;
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'head' AND value = old.head_oid;
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'actor' AND value = CAST(old.actor_id AS TEXT);
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'branch' AND value = old.head_branch;
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'status' AND value = old.status;
  UPDATE ci_run_counts SET n = n - 1 WHERE dim = 'conclusion' AND value = old.conclusion;
END;
