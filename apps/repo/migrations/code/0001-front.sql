-- The code aspect: what the engine answered for the repository's front page (code-front.ts).

-- One row for each of the page's reads, replaced when the default branch moves.
-- `params`: every param of the read, the commit's id among them, as JSON; `version`: code-cache.ts's
-- CODE_CACHE_VERSION. An answer is given only where both match.
-- `nonce`: in a README's marks, where each reader's links go; made for each filling.
-- `answer`: {ok, value | status, message, detail} as JSON; null for one that isn't kept.
CREATE TABLE code_front (
  action TEXT PRIMARY KEY,
  params TEXT NOT NULL,
  nonce TEXT NOT NULL,
  version INTEGER NOT NULL,
  answer TEXT
) STRICT;
