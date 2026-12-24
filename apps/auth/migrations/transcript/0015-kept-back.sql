-- What stayed on the computer of a session's conversation (githost/githost#987). githost-runner says it with a
-- line of its own, where a data rule or not knowing of one holds the conversation back. A message its agent
-- read there has no line here, and so no answer, and its page has to say so rather than wait for one.
--
-- From the newest thing githost had before the first such line, by the conversation's clock (0: all of it), to
-- when the next line that did come was written. A null `keptBackTo` with a `keptBackFrom`: it stays still.
ALTER TABLE Transcript ADD COLUMN keptBackFrom INTEGER;
ALTER TABLE Transcript ADD COLUMN keptBackTo INTEGER;
-- 1 where the conversation began to stay there after the message, before another turn was seen to begin: anything
-- more the agent said in that turn is there.
ALTER TABLE TranscriptAnswer ADD COLUMN keptBack INTEGER NOT NULL DEFAULT 0;
