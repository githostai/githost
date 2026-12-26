-- Every goal the owner's agents were ever given, by its words (githost#1127): somebody who asks weeks later whether they
-- asked for something finds the job, also when the agent has moved on or been retired. One row a goal, kept until its
-- agent's account is deleted. A copy: the agent's own account keeps the goals (auth's GoalAct), tells each as it changes,
-- and tells them all again when asked to (PUT /agents/goals).
--
-- id is its order, newest asked last: set_at times 512, and one more for each other goal set in the same millisecond. A
-- goal is known by its agent and when it was set. words: the goal's own, whole. repo_id, number, title: the issue it is,
-- where it's an issue's name in one of this owner's repositories and nothing else; the title as `reviews` has it, '' while
-- that isn't there. now: it's the last the agent was asked for, and the agent is in agent_listing. state, claim and called
-- are as last told: called is the answer to this goal, never to one before it. said_id: the agent's last status as it
-- stopped being its goal, where it said one since it was set.
--
-- asked_for and asked_for_issue (0001) are read and written no more. They stay for one release, so that the one before
-- runs again if it must: its search then has the goals as they were here, and each goal set since once that changes next.
CREATE TABLE job (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL,
  set_at INTEGER NOT NULL,
  set_by INTEGER NOT NULL,
  words TEXT NOT NULL,
  repo_id INTEGER,
  number INTEGER,
  title TEXT,
  now INTEGER NOT NULL,
  state TEXT NOT NULL,
  claim TEXT,
  called TEXT,
  said_id INTEGER,
  UNIQUE (account_id, set_at)
) STRICT;
CREATE INDEX job_issue ON job (repo_id, number) WHERE repo_id IS NOT NULL;
CREATE INDEX job_now ON job (account_id) WHERE now = 1;

-- Its words, or its issue's title: one or the other. who: `xnow` or `xwas`, and `c<id>` for the agent and each account
-- above it, so a reader who doesn't own them all finds their own however many others match. It narrows, and never
-- decides: who may read each is asked of the rows. A goal that's an issue in another owner's repository has no entry.
CREATE VIRTUAL TABLE job_words USING fts5(asked, who, tokenize = 'porter unicode61 remove_diacritics 2');
INSERT INTO job_words (job_words, rank) VALUES ('pgsz', 64000);

-- From the goal each agent has or last finished, as its listing says it: cut to a line, until its account tells it whole.
-- Those before it come only from the agents' accounts.
INSERT INTO job (id, account_id, set_at, set_by, words, repo_id, number, title, now, state, claim, called)
SELECT l.goal_set_at * 512 + row_number() OVER (PARTITION BY l.goal_set_at ORDER BY l.account_id) - 1,
  l.account_id, l.goal_set_at, l.goal_set_by, l.goal_sentence, i.repo_id, i.number, i.title,
  l.goal_state <> 'cleared', l.goal_state,
  CASE WHEN l.claimed_at IS NOT NULL
    THEN json_object('at', l.claimed_at, 'evidence', json(COALESCE(l.goal_said ->> '$.claimed', '[]'))) END,
  CASE WHEN l.goal_said ->> '$.call.at' >= l.goal_set_at THEN l.goal_said ->> '$.call' END
FROM agent_listing l LEFT JOIN asked_for_issue i ON i.account_id = l.account_id AND i.named = l.goal_sentence
WHERE l.goal_sentence <> '' AND l.goal_state IS NOT NULL AND l.goal_set_at IS NOT NULL AND l.goal_set_by IS NOT NULL;

INSERT INTO job_words (rowid, asked, who)
SELECT j.id, COALESCE(j.title, j.words),
  CASE j.now WHEN 1 THEN 'xnow' ELSE 'xwas' END || ' c' || j.account_id || COALESCE(
    (SELECT group_concat(' c' || c.value, '') FROM json_each((SELECT chain FROM accounts a WHERE a.account_id = j.account_id)) c), '')
FROM job j
WHERE j.repo_id IS NOT NULL OR NOT (j.words GLOB '?*/?*#[0-9]*'
  AND j.words NOT GLOB '*#*[^0-9]*' AND j.words NOT GLOB '*[^A-Za-z0-9_./#-]*' AND j.words NOT GLOB '*/*/*')
ORDER BY j.id;
