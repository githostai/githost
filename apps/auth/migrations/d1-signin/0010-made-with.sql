-- The full-access token a way to sign in was added with, or an administrator's sign-in link made with, as
-- {"account", "tokens"}: whose token, and its id, its maker's, and so on up to one made signed in. The whole
-- line, because a token's row is deleted 90 days after it ends and this database can't follow that. A method
-- added by following a link carries the link's. Null where no token was used, and from before this was kept.
ALTER TABLE identities ADD COLUMN made_with TEXT;
ALTER TABLE links ADD COLUMN made_with TEXT;
