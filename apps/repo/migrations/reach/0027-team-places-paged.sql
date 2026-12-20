-- Removing a team, or a member, costs the request a fixed number of rows (githost#220): the team's
-- members and grants, and a leaving member's team places, go afterwards from the queue a page at a time,
-- and every reader refuses them from the act on (reach-sql.ts placeStands).

-- When a place on a team was given, by the clock rows and withdrawal marks share
-- (AccessSetSql.timeAfterMarks): a mark of the member's leaving refuses the places given by its time,
-- and its cascade deletes them before the mark goes. A place given after it, as someone leaves and is
-- added back, stands. Existing places are stamped after every mark by access-set 0003, which runs
-- after mark_clock exists.
ALTER TABLE team_members ADD COLUMN added_at INTEGER NOT NULL DEFAULT 0;

-- A leaving member's places, in the order the cascade deletes them: those given by the mark's time,
-- one range, whatever places they were given since.
CREATE INDEX team_members_added ON team_members (account_id, added_at);

-- The teams deleted whose members and grants the queue is still deleting (reach/team-gone), and the
-- act that deleted each (as withdrawals.cause), which the deletions' audit entries follow from. A team
-- id is never handed out twice (team_ids), so a row left of one names no team that exists, and finding
-- them is a seek of each table's team index from this list, never a scan for rows without a team.
CREATE TABLE teams_gone (
  team_id INTEGER PRIMARY KEY,
  cause TEXT
);
