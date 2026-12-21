-- The largest rows of each kind, and of one issue, read a page at a time however many rows the other
-- kind or the issue's other agents hold: issues' and rules' rows each in their own index by size, as
-- GET /spend and GET /spend/rules ask (spend-sql.ts selectTop), and one subject's by size
-- (selectSubject).
DROP INDEX costs_micro_usd;
CREATE INDEX costs_issues ON costs (micro_usd) WHERE substr(subject, 1, 1) = '#';
CREATE INDEX costs_rules ON costs (micro_usd) WHERE substr(subject, 1, 1) != '#';
CREATE INDEX costs_subject ON costs (subject, micro_usd);
