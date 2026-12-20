-- A personal token's value a renewal replaced (POST /tokens/:tokenId/rotate, githost#548): revoked, with
-- a newer row on the same app id that is the token now. Settings › Tokens lists the token once, as
-- its newer row, so the list reads its ended half by TokenShownEnded, which holds no replaced value:
-- a token renewed hourly would otherwise leave thousands of rows for each page to pass over.
-- Retention still finds every ended row by TokenEnded.
ALTER TABLE Token ADD COLUMN replacedAt INTEGER;

-- The values renewals replaced before this: an older row with a later one on the same app id.
UPDATE Token SET replacedAt = revokedAt
  WHERE kind = 'p' AND appId IS NOT NULL AND revokedAt IS NOT NULL
    AND EXISTS (SELECT 1 FROM Token AS n WHERE n.appId = Token.appId AND n.kind = 'p'
      AND n.createdAt > Token.createdAt);

CREATE INDEX TokenShownEnded ON Token (min(coalesce(revokedAt, expiresAt), coalesce(expiresAt, revokedAt)))
  WHERE kind = 'p' AND replacedAt IS NULL;
