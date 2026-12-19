-- The watches that answer once, newest first: whether the principal waits on one is asked at each of
-- an agent's turns' ends (GET /watches/waiting), so it reads these rows alone, however many it has.
CREATE INDEX watches_once ON watches (updated_at) WHERE thing IS NOT NULL;
