-- The Claude limit's reset it slept on when it last woke before that had come (ms): an answer since says that the limit
-- has lifted. Null for any other wake.
ALTER TABLE Session ADD COLUMN wokeFrom INTEGER;

-- When its home was last told that Claude answered it, once each time it comes up. Null: never.
ALTER TABLE Session ADD COLUMN answerToldAt INTEGER;
