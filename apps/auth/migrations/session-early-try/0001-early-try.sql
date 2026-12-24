-- While githost tries it before its Claude limit resets (ms): the reset it waited for, which stands if the try comes
-- to nothing. 0 once Claude answered it, until whoever made it hears that it's back. Null otherwise.
ALTER TABLE Session ADD COLUMN earlyTry INTEGER;
