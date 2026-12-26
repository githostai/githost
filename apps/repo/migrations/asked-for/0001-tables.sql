-- What each of the owner's agents was asked for, by its words (githost#1126): somebody who remembers the job and not
-- which agent has it finds it by those. One entry an agent, rowid its account id: the goal it has or last finished, as
-- agent_listing's goal_sentence says it, and none for one that was never asked, or whose goal was cleared.
--
-- asked: the goal's words, or, for a goal that's only an issue's name, which says nothing itself, that issue's title:
-- one or the other, never both, and asked_for_issue says which. chain: a word `c<id>` for the agent and each account
-- above it, so a reader who doesn't own them all finds their own however many others match. It narrows, and never
-- decides: who may read each is asked of the rows.
CREATE VIRTUAL TABLE asked_for USING fts5(asked, chain, tokenize = 'porter unicode61 remove_diacritics 2');
INSERT INTO asked_for (asked_for, rank) VALUES ('pgsz', 64000);

-- The agents whose entry is an issue's title: which issue, its title as the entry has it, and the goal that named it,
-- which goes on naming it once the repository has another name. Only whoever reads the repository finds one. An issue
-- in another owner's repository isn't known here, so an agent on one has no entry.
CREATE TABLE asked_for_issue (
  account_id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  named TEXT NOT NULL
) STRICT;
CREATE INDEX asked_for_issue_of ON asked_for_issue (repo_id, number);

-- From the goals the agents have, as asked-for-ops.ts writes them from here on.
INSERT INTO asked_for_issue (account_id, repo_id, number, title, named)
SELECT g.account_id, r.repo_id, g.number, COALESCE(v.title, ''), g.named
FROM (
  SELECT account_id, goal_sentence AS named,
    lower(substr(goal_sentence, 1, instr(goal_sentence, '/') - 1)) AS owner,
    lower(substr(goal_sentence, instr(goal_sentence, '/') + 1, instr(goal_sentence, '#') - instr(goal_sentence, '/') - 1)) AS repo,
    CAST(substr(goal_sentence, instr(goal_sentence, '#') + 1) AS INTEGER) AS number
  FROM agent_listing
  WHERE goal_state <> 'cleared' AND goal_sentence GLOB '?*/?*#[0-9]*'
    AND goal_sentence NOT GLOB '*#*[^0-9]*' AND goal_sentence NOT GLOB '*[^A-Za-z0-9_./#-]*' AND goal_sentence NOT GLOB '*/*/*'
) g
CROSS JOIN tenant t
JOIN accounts o ON o.account_id = t.tenant_id AND lower(o.login) = g.owner
JOIN repos r ON r.owner_id = t.tenant_id AND r.name_lc = g.repo
LEFT JOIN reviews v ON v.repo_id = r.repo_id AND v.number = g.number;

INSERT INTO asked_for (rowid, asked, chain)
SELECT l.account_id, COALESCE(i.title, l.goal_sentence),
  'c' || l.account_id || COALESCE(
    (SELECT group_concat(' c' || c.value, '') FROM json_each((SELECT chain FROM accounts a WHERE a.account_id = l.account_id)) c), '')
FROM agent_listing l
LEFT JOIN asked_for_issue i ON i.account_id = l.account_id
WHERE l.goal_state <> 'cleared' AND l.goal_sentence <> ''
  AND (i.account_id IS NOT NULL OR NOT (l.goal_sentence GLOB '?*/?*#[0-9]*'
    AND l.goal_sentence NOT GLOB '*#*[^0-9]*' AND l.goal_sentence NOT GLOB '*[^A-Za-z0-9_./#-]*'
    AND l.goal_sentence NOT GLOB '*/*/*'))
ORDER BY l.account_id;
