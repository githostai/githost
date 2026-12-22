// The repo-stands aspect's DO SQL: who works in a repository, from the roles reach keeps.
import type { SqlStorage } from "@cloudflare/workers-types";
import { AGENT_IDS } from "@githost/directory/read";

/**
 * The agents with a role on a repository, after `after`, by id: one given on it, or on all of its owner's. Both
 * outlive its deletion, so they're the same while it's deleted. Two index walks, `limit` rows each.
 */
function selectAgents(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly id: number }>(
      "SELECT id FROM (SELECT account_id AS id FROM access WHERE repo_id = ?1 AND account_id > ?2 " +
        "ORDER BY account_id LIMIT ?3) " +
        "UNION SELECT id FROM (SELECT account_id AS id FROM agent_all WHERE account_id > ?2 " +
        "ORDER BY account_id LIMIT ?3) ORDER BY id LIMIT ?3",
      repoId,
      Math.max(after, AGENT_IDS - 1),
      limit,
    )
    .toArray()
    .map((row) => row.id);
}

export { selectAgents };
