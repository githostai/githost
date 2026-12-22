-- The browsers a token opened, one token at a time, newest first: Settings › Sign-in methods lists the
-- tokens, each with how many it has open (githost#762), and ending a token ends all of them. It reads
-- both of the indexes it replaces, by token and by time.
DROP INDEX TokenOpened;
DROP INDEX TokenOpenedBy;
CREATE INDEX TokenOpenedBy ON Token (accountId, openedBy, createdAt, tokenId) WHERE openedBy IS NOT NULL;
