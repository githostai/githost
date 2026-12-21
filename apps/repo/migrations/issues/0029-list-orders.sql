-- The lists' orders: issues and pull requests apart by state, newest first, so a list of one never
-- passes over the other, and either by how many comments it has (issues-list-sql.ts).
CREATE INDEX issues_kind ON issues (is_pull, state, number);

CREATE INDEX issues_comments ON issues (comments);
