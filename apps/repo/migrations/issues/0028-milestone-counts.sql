-- Each milestone's open and closed issues and pull requests, kept by these triggers as issues come,
-- go, move between milestones or open and close, so reading a milestone or a page of them reads a row
-- each (issues-sql.ts MILESTONE_COLUMNS), not every issue in it. Derived, so an export leaves it out
-- and a restore's issues count themselves in. A migration that rebuilds `issues` makes these again.
CREATE TABLE milestone_counts (
  number INTEGER PRIMARY KEY,
  open INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0
);

INSERT INTO milestone_counts (number, open, closed)
  SELECT milestone, SUM(state = 'open'), SUM(state = 'closed') FROM issues
  WHERE milestone IS NOT NULL GROUP BY milestone;

CREATE TRIGGER milestone_counts_ai AFTER INSERT ON issues WHEN new.milestone IS NOT NULL BEGIN
  INSERT INTO milestone_counts (number, open, closed)
    VALUES (new.milestone, new.state = 'open', new.state = 'closed')
    ON CONFLICT (number) DO UPDATE SET open = open + excluded.open, closed = closed + excluded.closed;
END;

CREATE TRIGGER milestone_counts_ad AFTER DELETE ON issues WHEN old.milestone IS NOT NULL BEGIN
  UPDATE milestone_counts SET open = open - (old.state = 'open'), closed = closed - (old.state = 'closed')
  WHERE number = old.milestone;
END;

CREATE TRIGGER milestone_counts_au AFTER UPDATE OF milestone, state ON issues
  WHEN old.milestone IS NOT new.milestone OR old.state IS NOT new.state BEGIN
  UPDATE milestone_counts SET open = open - (old.state = 'open'), closed = closed - (old.state = 'closed')
  WHERE number = old.milestone;
  INSERT INTO milestone_counts (number, open, closed)
    SELECT new.milestone, new.state = 'open', new.state = 'closed' WHERE new.milestone IS NOT NULL
    ON CONFLICT (number) DO UPDATE SET open = open + excluded.open, closed = closed + excluded.closed;
END;

-- A milestone purged after its restore window takes its count with it.
CREATE TRIGGER milestone_counts_milestone_ad AFTER DELETE ON milestones BEGIN
  DELETE FROM milestone_counts WHERE number = old.number;
END;
