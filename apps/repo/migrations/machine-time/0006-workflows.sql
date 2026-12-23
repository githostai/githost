-- What each workflow's jobs used of the month's machines, the one that used the most first: how many
-- jobs, how long they ran, and what that cost at the rates when each was charged. A repository is by its
-- id, named as it's read. `name` is the workflow's, as its last job had it.
CREATE TABLE machine_workflows (
  period TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  jobs INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  micros INTEGER NOT NULL,
  PRIMARY KEY (period, repo_id, path)
) WITHOUT ROWID;
CREATE INDEX machine_workflows_most ON machine_workflows (period, micros DESC);
