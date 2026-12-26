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

/** Who an agent with a goal here can answer to: the columns its row names them in, each with an index. */
const ANSWERS_TO = ["owner_id", "set_by", "set_by_person"] as const;

/**
 * The agents whose goal issue or pull request `number` is and that answer to one of `to` (the writer, and the
 * organization they're in): the newest told first, at most `most` for each of `to` in each column. Only those are
 * read, so strangers' agents on a public issue never take the place of the writer's own.
 */
function selectOn(
  sql: SqlStorage,
  number: number,
  to: readonly number[],
  most: number,
): Goals.Held[] {
  const held = new Map<number, Goals.Held & { readonly at: number }>();
  for (const column of ANSWERS_TO)
    for (const id of to)
      for (const row of sql.exec<{
        agentId: number;
        ownerId: number;
        setBy: number;
        setByPerson: number | null;
        at: number;
      }>(
        "SELECT agent_id AS agentId, owner_id AS ownerId, set_by AS setBy, set_by_person AS setByPerson, at " +
          `FROM agent_goals WHERE number = ? AND ${column} = ? ORDER BY at DESC LIMIT ?`,
        number,
        id,
        most,
      ))
        held.set(row.agentId, row);
  return [...held.values()].toSorted((a, b) => b.at - a.at);
}

export { MAX_HELD, goalsMigrations as migrations, put, selectOn };
