-- Why the session isn't working, as a key of lib's causes table (causes.ts): why it ended, or why
-- its last wake was refused while it sleeps. Set beside endedWhy and wakeRefused, from the cause the
-- runner reported or githost set. Null while nothing stands against it.
ALTER TABLE Session ADD COLUMN stopCause TEXT;

-- Each session already ended or refused a wake takes the cause its words were read for (ending.ts),
-- first match wins. Where a pattern there needs more than LIKE can say, the general key stands.
WITH p (ord, pat, cause) AS (
  VALUES
    (1, 'ended on its machine', 'closed'),
    (2, 'moved to another window', 'moved'),
    (3, '%computer was removed%', 'computer-removed'),
    (4, '%budget is spent%', 'budget'),
    (4, '%budget spent%', 'budget'),
    (4, '%out of budget%', 'budget'),
    (5, '%usage limit%', 'limit'),
    (5, '%weekly limit%', 'limit'),
    (5, '%rate limit%', 'limit'),
    (5, '%hit your %limit%', 'limit'),
    (6, '%not logged in%', 'credential'),
    (6, '%claude login%', 'credential'),
    (7, '%refused this agent''s Claude key%', 'key-refused'),
    (8, '%no secret for its model%', 'no-key'),
    (8, '%no Claude credential for this agent%', 'no-key'),
    (8, '%isn''t for this agent.%', 'no-key'),
    (9, '%There''s no model named % that it can use.', 'no-model'),
    (9, '%Its model wasn''t found.', 'no-model'),
    (10, '%hasn''t answered since it was last started%', 'unanswered'),
    (11, '%sandbox can''t run%', 'sandbox-failed'),
    (12, '%role''s guide%', 'role-unread'),
    (12, '%roles guide%', 'role-unread'),
    (12, 'role: %', 'role-unread'),
    (13, '%git clone%', 'fetch-failed'),
    (13, '%git fetch%', 'fetch-failed'),
    (14, '%every container is in use%', 'no-machine'),
    (14, '%no containers run here%', 'no-machine'),
    (15, '%has used % minutes%', 'machine-minutes'),
    (15, '%minutes are used%', 'machine-minutes'),
    (16, '%cloud machines reached their limit%', 'machine-limit'),
    (16, '%cloud machines have reached their limit%', 'machine-limit'),
    (17, '%never started: no runner took it%', 'never-taken'),
    (18, '%machine stopped in the middle of its turn%', 'machine-stopped'),
    (19, '%Claude Code crashed in the middle of its turn%', 'harness-failed'),
    (20, 'lost: %', 'machine-lost'),
    (20, '%stopped reporting%', 'machine-lost'),
    (20, '%container was ended%', 'machine-lost'),
    (20, '%container stopped%', 'machine-lost'),
    (20, '%stopped % times in a row%', 'machine-lost'),
    (20, '%ended on the runner%', 'machine-lost'),
    (20, '%runner didn''t answer%', 'machine-lost'),
    (20, '%didn''t finish stopping%', 'machine-lost'),
    (21, '%disk is full%', 'disk-full'),
    (21, '%disk is nearly full%', 'disk-full'),
    (21, '%no space left%', 'disk-full'),
    (22, '%memory%restore%', 'memory-failed'),
    (22, '%memory%save%', 'memory-failed'),
    (22, '%restore%memory%', 'memory-failed'),
    (22, '%save%memory%', 'memory-failed'),
    (23, '%its last turn failed%', 'turn-refused'),
    (23, '%API Error%', 'turn-refused')
),
s (accountId, id, state, why, said) AS (
  SELECT accountId, id, state,
    CASE WHEN state = 'ended' THEN coalesce(endedWhy, '') ELSE wakeRefused END,
    CASE WHEN state = 'ended' THEN coalesce(endedWhy, '') ELSE
      CASE WHEN wakeRefused LIKE 'failed: %' THEN substr(wakeRefused, 9) ELSE wakeRefused END END
  FROM Session WHERE state = 'ended' OR (state = 'asleep' AND wakeRefused IS NOT NULL)
),
m (accountId, id, cause) AS (
  SELECT s.accountId, s.id,
    CASE
      WHEN s.state = 'ended' THEN
        CASE
          WHEN s.why LIKE 'stopped, not confirmed%' OR s.why LIKE 'stopped; its runner didn''t%' THEN 'stop-unconfirmed'
          WHEN s.why LIKE 'stopped%' THEN 'stopped'
          WHEN s.why = 'revoked' THEN 'revoked'
          WHEN s.why LIKE 'renewed%' THEN 'renewed'
          WHEN s.why LIKE 'retired%' THEN 'retired'
          WHEN s.why = 'forgotten' THEN 'ended'
          WHEN s.why LIKE 'failed: %' THEN coalesce(
            (SELECT cause FROM p WHERE substr(s.why, 9) LIKE p.pat ORDER BY ord LIMIT 1), 'start-failed')
          ELSE coalesce((SELECT cause FROM p WHERE s.why LIKE p.pat ORDER BY ord LIMIT 1), 'ended')
        END
      ELSE (
        SELECT CASE
          WHEN t.c = 'budget' THEN 'budget'
          WHEN s.said LIKE 'its last turn failed%' THEN
            CASE WHEN t.r IN ('limit', 'no-model', 'no-key', 'unanswered', 'sandbox-failed') THEN t.r ELSE 'turn-refused' END
          ELSE coalesce(t.c, 'wake-refused')
        END
        FROM (
          SELECT
            (SELECT cause FROM p WHERE s.said LIKE p.pat ORDER BY ord LIMIT 1) AS c,
            (SELECT cause FROM p
              WHERE ltrim(substr(s.said, length('its last turn failed:') + 1)) LIKE p.pat
              ORDER BY ord LIMIT 1) AS r
        ) AS t
      )
    END
  FROM s
)
UPDATE Session SET stopCause = (
  SELECT m.cause FROM m WHERE m.accountId = Session.accountId AND m.id = Session.id
)
WHERE state = 'ended' OR (state = 'asleep' AND wakeRefused IS NOT NULL);
