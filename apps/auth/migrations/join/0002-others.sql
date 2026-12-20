-- Who else may start agents on the computer, as the page's yes said: account ids, a JSON array. Null, or
-- empty, is nobody else. They go on the computer's own list (RunnerAllowed) as it collects its credential.
ALTER TABLE ComputerJoin ADD COLUMN others TEXT;
