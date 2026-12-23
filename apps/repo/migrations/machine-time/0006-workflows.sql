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

-- The limit holds workflows too from here, so what its people were told of it this month no longer says
-- it all: 1 is told, of less than it holds now. They're told again at 80% of it, and at it.
UPDATE machine_months SET noticed = 1 WHERE noticed > 0;
