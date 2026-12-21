-- Which token made this one, when a token did (madeWith 'token'): its id, in the maker's account
-- (madeBy). A full-access token is its person, so what it makes outlives it, as what a person makes
-- signed in outlives that session; this keeps the line, so the Security log can name the token and
-- ending what came from one stays possible. Null where no token made it.
ALTER TABLE Token ADD COLUMN madeWithToken TEXT;
