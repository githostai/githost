-- The best role a person's teams give them on each repository, and a team that gives it
-- (githost/githost#629): a rank through teams reads this one row, whatever the teams, where it read
-- each of the person's places. A row is taken while its team's place and grant still stand and give
-- that much, and worked out from the places otherwise (ReachSql's `member` term), so a removal is exact
-- from its act; the queue (reach/team-ranks) rewrites the rows a change reaches. Agents hold nothing through teams, so they
-- have none. Ranks count as ReachSql.rankOf does: 1 read … 5 admin.
CREATE TABLE team_ranks (
  account_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  rank INTEGER NOT NULL CHECK (rank BETWEEN 1 AND 5),
  team_id INTEGER NOT NULL,
  PRIMARY KEY (account_id, repo_id)
) WITHOUT ROWID;

-- The rows a team gives, by team and then person: what a team's deletion, or a place's removal,
-- rewrites.
CREATE INDEX team_ranks_team ON team_ranks (team_id, account_id);

-- Filled from this object's own places and grants: each person's best, through a team that exists.
-- With MAX, SQLite takes the bare team_id from a row that holds it.
INSERT INTO team_ranks (account_id, repo_id, rank, team_id)
SELECT tm.account_id, g.repo_id,
  MAX(CASE g.role WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3
    WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END) AS rank,
  g.team_id
FROM team_members tm
JOIN team_grants g ON g.team_id = tm.team_id
JOIN teams t ON t.team_id = tm.team_id
WHERE tm.account_id < 1073741824
GROUP BY tm.account_id, g.repo_id
HAVING rank > 0;

-- What changed that team_ranks hasn't caught up with: a place (team, person, repo 0) or a grant (team,
-- account 0, repository), written by the triggers below in the act that changes it, and walked by
-- reach/team-ranks a page at a time from `after` (a repository for a place, a person for a grant). A
-- change while one is walked starts it again from the first page.
CREATE TABLE team_ranks_due (
  team_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  repo_id INTEGER NOT NULL,
  after INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, account_id, repo_id)
) WITHOUT ROWID;

-- A person's rows on a repository by the team that gives them: what a grant's change rewrites.
CREATE INDEX team_ranks_repo ON team_ranks (repo_id, team_id);

-- Each deletes and then inserts: an upsert's own conflict rule would take the place of OR REPLACE here.
CREATE TRIGGER team_ranks_place_ai AFTER INSERT ON team_members WHEN new.account_id < 1073741824 BEGIN
  DELETE FROM team_ranks_due WHERE team_id = new.team_id AND account_id = new.account_id AND repo_id = 0;
  INSERT INTO team_ranks_due (team_id, account_id, repo_id) VALUES (new.team_id, new.account_id, 0);
END;
CREATE TRIGGER team_ranks_place_ad AFTER DELETE ON team_members WHEN old.account_id < 1073741824 BEGIN
  DELETE FROM team_ranks_due WHERE team_id = old.team_id AND account_id = old.account_id AND repo_id = 0;
  INSERT INTO team_ranks_due (team_id, account_id, repo_id) VALUES (old.team_id, old.account_id, 0);
END;
CREATE TRIGGER team_ranks_grant_ai AFTER INSERT ON team_grants BEGIN
  DELETE FROM team_ranks_due WHERE team_id = new.team_id AND account_id = 0 AND repo_id = new.repo_id;
  INSERT INTO team_ranks_due (team_id, account_id, repo_id) VALUES (new.team_id, 0, new.repo_id);
END;
CREATE TRIGGER team_ranks_grant_au AFTER UPDATE OF role ON team_grants WHEN old.role IS NOT new.role BEGIN
  DELETE FROM team_ranks_due WHERE team_id = new.team_id AND account_id = 0 AND repo_id = new.repo_id;
  INSERT INTO team_ranks_due (team_id, account_id, repo_id) VALUES (new.team_id, 0, new.repo_id);
END;
CREATE TRIGGER team_ranks_grant_ad AFTER DELETE ON team_grants BEGIN
  DELETE FROM team_ranks_due WHERE team_id = old.team_id AND account_id = 0 AND repo_id = old.repo_id;
  INSERT INTO team_ranks_due (team_id, account_id, repo_id) VALUES (old.team_id, 0, old.repo_id);
END;

-- A team's grants in order of repository, which a place's walk pages through: the index held the team
-- alone, so each page would have sorted every grant the team has.
DROP INDEX team_grants_team;
CREATE INDEX team_grants_team ON team_grants (team_id, repo_id);
