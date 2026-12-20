-- The deployments aspect, version 3: a page asked by ref or by task walks its own index, as one by
-- environment or sha does, rather than the whole table; and how many environments there are is kept
-- in one row as they're made and deleted, so the environments' page doesn't count them.
CREATE INDEX deployments_ref ON deployments (ref, deployment_id);
CREATE INDEX deployments_task ON deployments (task, deployment_id);

CREATE TABLE environment_count (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  n INTEGER NOT NULL
);
-- Filled before its triggers: the environments there are now.
INSERT INTO environment_count (one, n) SELECT 1, count(*) FROM environments;
CREATE TRIGGER environment_count_ai AFTER INSERT ON environments BEGIN
  UPDATE environment_count SET n = n + 1 WHERE one = 1;
END;
CREATE TRIGGER environment_count_ad AFTER DELETE ON environments BEGIN
  UPDATE environment_count SET n = n - 1 WHERE one = 1;
END;
