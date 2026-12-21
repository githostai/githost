-- A person's rank on a repository being worked out again a page of their team places at a time
-- (githost/githost#685): where the walk has got to (`after_team`) and the best found so far. Without
-- it, working out one row read every place its person has, so a step grew with that person's teams.
-- At most a row or two: a step stops at the one it couldn't finish.
CREATE TABLE team_ranks_refreshing (
  account_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  after_team INTEGER NOT NULL,
  rank INTEGER NOT NULL,
  team_id INTEGER,
  PRIMARY KEY (account_id, repo_id)
) WITHOUT ROWID;

CREATE INDEX team_ranks_refreshing_repo ON team_ranks_refreshing (repo_id);

-- A change to the person's places, or to the repository's grants, starts the walk again from the first
-- page: what it found so far may no longer stand. (A row it writes names the team that gives it, and a
-- read takes it only while that team's place and grant still give that much, so it never gives more.)
CREATE TRIGGER team_ranks_refreshing_due AFTER INSERT ON team_ranks_due BEGIN
  DELETE FROM team_ranks_refreshing WHERE new.repo_id = 0 AND account_id = new.account_id;
  DELETE FROM team_ranks_refreshing WHERE new.account_id = 0 AND repo_id = new.repo_id;
END;
