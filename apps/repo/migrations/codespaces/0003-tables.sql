-- GitHub's Codespaces secrets at one level, in the keys object of that level (`r<repoId>` for a
-- repository's, `a<accountId>` for a user's or an organization's). Program
-- projects/keys/notebooks/codespace-secrets.md, "The design".
--
-- A value is kept only as a box sealed to the engine's keys ring (KEYS_PUBLIC_KEYS), bound to
-- `codespace-secret <scope> <NAME>`: nothing in this Worker opens it. `place` is githost's one addition,
-- "where it may go" (lib's KeyPlace, as JSON); null is GitHub's own behavior, the value in the environment.
-- `visibility` and the selected repositories are an account level's only; a repository's secret has 'all'.
CREATE TABLE codespaces_secrets (
  name TEXT PRIMARY KEY,
  box TEXT NOT NULL,
  -- Up by one each time someone sets the value; a holder's write-back (a refreshed login) keeps it. A holder
  -- of an older version is told the value was set anew.
  version INTEGER NOT NULL,
  place TEXT,
  visibility TEXT NOT NULL CHECK (visibility IN ('all', 'private', 'selected')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by INTEGER NOT NULL,
  -- Which of a person's agents use their secret, and a held-back secret's stand-in shape
  -- (the wiki's How-an-agent-uses-a-key-it-never-sees; product's access.md §5, "Which secrets it may use"; program
  -- projects/keys/notebooks/secrets-held.md).
  --
  -- `agents` is a person's own secret's only (at a user's account): 'all' of the agents they answer for, or
  -- 'selected', those in codespaces_selected_agents. An organization's and a repository's are always 'all':
  -- their agents follow the repository roles. A new person's secret starts 'selected' with none, but for the
  -- model login (lib's secret-names.ts MODEL_LOGIN_NAMES), which starts 'all'.
  agents TEXT NOT NULL DEFAULT 'all'
    CHECK (agents IN ('all', 'selected')),
  -- What a held-back secret's stand-in looks like (lib's known-keys.ts KeyShape, as JSON: its kind's public
  -- prefix, its length, its alphabet), read from the value as it's set, so a start makes one without the
  -- value. Null: no place, or kept before this was (the stand-in then says nothing of the key, KeyShape's
  -- unknown shape).
  shape TEXT,
  -- A repository's secret restored from a backup (codespaces-export.ts). Its box opens only for the
  -- repository it was sealed in (`codespace-secret r<id> <NAME>`), and a restored repository has a new id, so
  -- the secret keeps the level its box was sealed for, `r<id>`, which only a site administrator's restore
  -- writes: the exported repository's, or the one that repository's own row named. Null: sealed for this
  -- level, as every secret set here is. Setting the value again seals it for this level and clears it.
  sealed_as TEXT
);

CREATE TABLE codespaces_selected (
  -- Removed with its secret, in the same transaction (codespaces-sql.ts deleteSecret).
  name TEXT NOT NULL,
  repo_id INTEGER NOT NULL,
  PRIMARY KEY (name, repo_id)
) WITHOUT ROWID;

CREATE INDEX codespaces_selected_repo ON codespaces_selected (repo_id);

-- GitHub's `public-key`: a libsodium pair, as `gh secret set --app codespaces` seals to. Its private half is
-- sealed under DATA_KEYS for this level and id alone, so a value sealed to one level's key is never kept at
-- another.
CREATE TABLE codespaces_key (
  one INTEGER PRIMARY KEY CHECK (one = 1),
  key_id TEXT NOT NULL,
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL
);

CREATE TABLE codespaces_selected_agents (
  -- Removed with its secret, in the same transaction (codespaces-sql.ts deleteSecret).
  name TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  PRIMARY KEY (name, agent_id)
) WITHOUT ROWID;

-- "Which of this person's secrets does this agent use" (forAgent, a start): one range, by agent.
CREATE INDEX codespaces_selected_agents_agent ON codespaces_selected_agents (agent_id);
