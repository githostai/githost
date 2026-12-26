// The goals aspect's table (migrations/agent-goals): the issue or pull request here that's each agent's goal.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/agent-goals/0001-tables.sql";
import type * as Goals from "./goals.ts";

const goalsMigrations: readonly Migration[] = [
  { aspect: "agent-goals", version: 1, name: "tables", sql: migration0001 },
];

/** The most agents heard by one goal: the newest set. An issue takes as many assignees. */
const MAX_HELD = 10;

/** Keep what `agentId`'s goal is here, unless something told later is kept already. */
function put(
  sql: SqlStorage,
  agentId: number,
  { ownerId, goal, at }: Goals.Told,
): void {
  sql.exec(
    "INSERT INTO agent_goals (agent_id, owner_id, number, set_by, set_by_person, at) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (agent_id) DO UPDATE SET owner_id = excluded.owner_id, number = excluded.number, " +
      "set_by = excluded.set_by, set_by_person = excluded.set_by_person, at = excluded.at WHERE excluded.at >= at",
    agentId,
    ownerId,
    goal?.number ?? null,
    goal?.setBy ?? null,
    goal?.setByPerson ?? null,
    at,
  );
}

/** The agents whose goal issue or pull request `number` is, the newest told first: at most MAX_HELD. */
function selectOn(sql: SqlStorage, number: number): Goals.Held[] {
  return sql
    .exec<{
      agentId: number;
      ownerId: number;
      setBy: number;
      setByPerson: number | null;
    }>(
      "SELECT agent_id AS agentId, owner_id AS ownerId, set_by AS setBy, set_by_person AS setByPerson " +
        "FROM agent_goals WHERE number = ? ORDER BY at DESC LIMIT ?",
      number,
      MAX_HELD,
    )
    .toArray();
}

export { goalsMigrations as migrations, put, selectOn };
