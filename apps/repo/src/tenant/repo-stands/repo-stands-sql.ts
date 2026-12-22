// The repo-stands aspect's DO SQL: who works in a repository, from the roles reach keeps.
import type { SqlStorage } from "@cloudflare/workers-types";
import { AGENT_IDS } from "@githost/directory/read";
import type * as Reach from "../reach/reach.ts";
import * as ReachSql from "../reach/reach-sql.ts";

/**
 * The agents with a role on a repository, after `after`, by id, and whether they may write there: one given on it, or
 * on all of its owner's. Both outlive its deletion, so they're the same while it's deleted. Two index walks, `limit`
 * rows each.
 */
function selectAgents(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
): { readonly id: number; readonly writes: boolean }[] {
  const from = Math.max(after, AGENT_IDS - 1);
  const rows = [
    ...sql.exec<{ readonly id: number; readonly role: Reach.Role }>(
      "SELECT account_id AS id, role FROM access WHERE repo_id = ? AND account_id > ? ORDER BY account_id LIMIT ?",
      repoId,
      from,
      limit,
    ),
    ...sql.exec<{ readonly id: number; readonly role: Reach.Role }>(
      "SELECT account_id AS id, role FROM agent_all WHERE account_id > ? ORDER BY account_id LIMIT ?",
      from,
      limit,
    ),
  ];
  const writes = new Map<number, boolean>();
  for (const { id, role } of rows)
    writes.set(
      id,
      writes.get(id) === true ||
        ReachSql.rankOf(role) >= ReachSql.rankOf("write"),
    );
  return [...writes]
    .sort(([a], [b]) => a - b)
    .slice(0, limit)
    .map(([id, may]) => ({ id, writes: may }));
}

export { selectAgents };
