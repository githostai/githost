-- RunnerQueue aspect "codespace" v5: what its person's Account asked it to keep once their access to its
-- repository ended (program#474, 1307), as the job its githostd takes, JSON, until it's taken; null: none.
-- It holds a credential that pushes one ref for half an hour, so it's cleared as it's handed.
ALTER TABLE codespace ADD COLUMN keep TEXT CHECK (keep IS NULL OR json_valid(keep));
