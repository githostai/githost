-- When a stopping session's runner has to have stopped it: its token works until then, and then the
-- session ends. Set only for one left on a computer that's gone (a day). Null: an hour from its stop.
ALTER TABLE Session ADD COLUMN stopsBy INTEGER;
