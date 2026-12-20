// An agent's row as the lists of agents show it (lib/account/agents.ts reads them).

export interface OwnedAgent {
  login: string;
  name: string | null;
  owner: string | null;
  createdAt: number | null;
  revoked: boolean;
  /** Repositories it holds a grant on, when the API says: counted to Feed.REPOS_COUNTED, which reads "at least". */
  reposCount: number | null;
  /** Its last ref update anywhere, when the API says. */
  pushedAt: number | null;
  /** Its latest event of any kind (V2-2 last_active_at), within the feed's 90 days; null past them or never. */
  activeAt: number | null;
}
