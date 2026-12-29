-- A workflow that starts when another one's run moves (`on: workflow_run`, githost#414).

-- Which of the event's workflows a listener waits for, JSON {workflows, branches, ignored}: names or patterns, the last
-- two null where the file gives none. Null for every other event.
ALTER TABLE ci_listeners ADD COLUMN filter TEXT;

-- The run that started this one, JSON {runId, workflow, number, foreign}, named as it was then; null for any other run.
-- `foreign` says whether that one ran somebody else's code, so what this one does isn't taken for the repository's own.
ALTER TABLE ci_runs ADD COLUMN after TEXT;

-- What the default branch's workflows wait for was read without this event. Where one asks for it, they're read again at
-- the commit they were read at, before any push since: whatever happens next here has that done (ci-default-sql.ts unread).
UPDATE ci_default_state SET start_to = read_to, start_act = 0
  WHERE start_to IS NULL AND read_to > 0
  AND EXISTS (SELECT 1 FROM ci_workflows WHERE asks LIKE '%"workflow_run"%');
