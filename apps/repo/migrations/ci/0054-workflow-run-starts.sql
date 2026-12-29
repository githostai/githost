-- Runs that move start the workflows that wait for them from here on (githost#414). The default branches that ask for it
-- are read once more, as in 0051: one whose `workflow_run:` can't be understood is told so with a failed run, which the
-- release that only listened didn't do, and one that a release from before 0051 read since then listens again.
UPDATE ci_default_state SET start_to = read_to, start_act = 0
  WHERE start_to IS NULL AND read_to > 0
  AND EXISTS (SELECT 1 FROM ci_workflows WHERE asks LIKE '%"workflow_run"%');
