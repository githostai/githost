-- Who made a repository, asked by the repository: the instance's backup reads it for each one, and a
-- deleted repository's rows go by it. The table's own key starts with the agent.
CREATE INDEX agent_made_repos_by_repo ON agent_made_repos (repo_id);
