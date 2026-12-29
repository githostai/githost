-- An environment's variables (githost#420), in plain text as the repository's are (0029). They go only to a job
-- that names the environment and has met its rules, as its secrets do (0044), and by the same id, which is
-- never used again.
CREATE TABLE ci_environment_variables (
  environment_id INTEGER NOT NULL,
  environment TEXT NOT NULL,
  name TEXT NOT NULL,
  value TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (environment_id, name)
);
