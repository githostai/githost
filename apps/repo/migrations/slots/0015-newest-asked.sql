-- GET /ready gives what was asked newest first (slots/ready-ops.ts), so its index holds each kind's asks by
-- when they were asked, their repository beside them to group by. It takes the old one's name and place: only
-- /ready read that, a repository at a time, and a second index would be one more row written each time an ask
-- comes or goes. No row changes; the entries are those of the asks that stand.
DROP INDEX slots_ask;
CREATE INDEX slots_ask ON slots (ask, ask_at, repo_id) WHERE ask IS NOT NULL;
