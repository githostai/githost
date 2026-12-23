// The agents below one somebody took over that stopped with it, kept at the one taken over until whoever they answered
// to is told (below-ops.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Agents from "../agents/agents.ts";

/** One of them, as it said itself. */
interface StoppedBelow extends Agents.BelowBody {
  readonly agentId: number;
}

type Row = {
  toId: number;
  agentId: number;
  login: string;
  stopped: number;
  remote: number;
  at: number;
};

/** Keep what one says. Said again, it's kept once. */
function put(sql: SqlStorage, below: StoppedBelow): void {
  sql.exec(
    "INSERT INTO StoppedBelow (toId, agentId, login, stopped, remote, at) VALUES (?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT (toId, agentId) DO UPDATE SET login = excluded.login, stopped = excluded.stopped, " +
      "remote = excluded.remote, at = excluded.at",
    below.to,
    below.agentId,
    below.login,
    below.stopped ? 1 : 0,
    below.remote ? 1 : 0,
    below.at,
  );
}

/** Those `to` is still to be told of, by id, at most `limit`. */
function page(
  sql: SqlStorage,
  to: number,
  limit: number,
): readonly StoppedBelow[] {
  return sql
    .exec<Row>(
      "SELECT toId, agentId, login, stopped, remote, at FROM StoppedBelow WHERE toId = ? ORDER BY agentId LIMIT ?",
      to,
      limit,
    )
    .toArray()
    .map(({ toId, agentId, login, stopped, remote, at }) => ({
      to: toId,
      agentId,
      login,
      stopped: stopped === 1,
      remote: remote === 1,
      at,
    }));
}

/** `to` has been told of these, and not of one that came while they were. */
function told(sql: SqlStorage, to: number, ids: readonly number[]): void {
  sql.exec(
    "DELETE FROM StoppedBelow WHERE toId = ? AND agentId IN (SELECT value FROM json_each(?))",
    to,
    JSON.stringify(ids),
  );
}

export type { StoppedBelow as Val };
export { page, put, told };
