// The acted aspect's table (migrations/acted): when each agent was last at work here (acted.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/acted/0001-agents.sql";
import type * as Repo from "../repo/repo.ts";
import * as Acted from "./acted.ts";

const actedMigrations: readonly Migration[] = [
  { aspect: "acted", version: 1, name: "agents", sql: migration0001 },
];

/** How far behind an agent's row may fall: a busy one writes it once an hour, not with every act. */
const BEHIND_MS = 3_600_000;

/** `agentId` was at work here at `at`. A row at most, and none while the one there is recent. */
function note(sql: SqlStorage, agentId: Repo.AccountId, at: Repo.Millis): void {
  sql.exec(
    "INSERT INTO agent_acted (agent_id, at) VALUES (?1, ?2) " +
      "ON CONFLICT (agent_id) DO UPDATE SET at = excluded.at WHERE excluded.at >= agent_acted.at + ?3",
    agentId,
    at,
    BEHIND_MS,
  );
}

/** Which of `ids` are agents that have been quiet here, and for how long: a row each. */
function selectQuiet(
  sql: SqlStorage,
  ids: readonly Repo.AccountId[],
  now: Repo.Millis,
): readonly Acted.Quiet[] {
  if (ids.length === 0) return [];
  return sql
    .exec<{ agentId: number; at: number }>(
      "SELECT w.agent_id AS agentId, w.at FROM json_each(?) q CROSS JOIN agent_acted w ON w.agent_id = q.value WHERE w.at <= ?",
      JSON.stringify([...new Set(ids)]),
      Acted.quietSince(now),
    )
    .toArray()
    .map((r) => Acted.quietOf(r.agentId, r.at, now));
}

export { actedMigrations as migrations, note, selectQuiet };
