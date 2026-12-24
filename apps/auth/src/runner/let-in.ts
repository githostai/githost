// On whose right an agent works on a computer (githost#1037), at the computer's owner: which agents taking somebody off
// its list names as theirs. It allows and refuses nothing.
import { isAgentId } from "@githost/directory/read";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Runner from "./runner.ts";
import * as RunnerSql from "./runner-sql.ts";

/**
 * Say where an owned agent's live session runs, as its home told it, and on whose right. It's worked out once and kept
 * while the session is there for the same one, since each change is told again and its starter may have left by then:
 * its starter's own right, who is a person or on the list themselves, else that of the agent it was started beside.
 * Null where that agent has gone, or githost was never told.
 */
function place(sql: SqlStorage, at: Omit<Runner.Placement, "letIn">): void {
  RunnerSql.place(sql, { ...at, letIn: letInOf(sql, at) });
}

function letInOf(
  sql: SqlStorage,
  at: Omit<Runner.Placement, "letIn">,
): number | null {
  const { accountId, agentId, runnerId, startedBy } = at;
  if (startedBy === null) return null;
  const was = RunnerSql.selectPlacement(sql, accountId, agentId);
  if (
    was !== undefined &&
    was.runnerId === runnerId &&
    was.startedBy === startedBy &&
    was.letIn !== null
  )
    return was.letIn;
  if (
    !isAgentId(startedBy) ||
    RunnerSql.isAllowed(sql, { accountId, id: runnerId }, startedBy)
  )
    return startedBy;
  const starter = RunnerSql.selectPlacement(sql, accountId, startedBy);
  return starter?.runnerId === runnerId ? starter.letIn : null;
}

/**
 * The agents on a computer, and on whose right each is there. One told before the agent that started it was is worked
 * out from that one's row here: from one to the next, never the same twice, since two can have started each other.
 */
function on(sql: SqlStorage, ref: Runner.Ref): Runner.LetIn[] {
  const placed = new Map(
    RunnerSql.selectPlaced(sql, ref).map((p) => [p.agentId, p]),
  );
  return [...placed.values()].map((agent) => {
    const seen = new Set<number>();
    let at: Runner.Placement | undefined = agent;
    while (at !== undefined && at.letIn === null && !seen.has(at.agentId)) {
      seen.add(at.agentId);
      at = at.startedBy === null ? undefined : placed.get(at.startedBy);
    }
    return { agentId: agent.agentId, letIn: at?.letIn ?? null };
  });
}

export { on, place };
