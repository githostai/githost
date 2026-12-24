// An agent's history says where it went when it left one computer for another (githost/githost#926): somebody whose agent
// moved by itself asks first where it is now, and why.
import type { AgentSession } from "../sessions";

type Moving = Pick<
  AgentSession,
  "id" | "runner" | "startedAt" | "endedAt" | "stopCause"
>;

/** Where a session's agent was before, where it left that for this one. */
export interface Moved {
  /** The session it left. */
  readonly left: string;
  /** Each by name, as "sams-laptop" or "githost"; null where the reader isn't told, or it's gone. */
  readonly from: string | null;
  readonly to: string | null;
}

/**
 * The sessions of `sessions` that an agent moved to, by id. It moved where the one before ran somewhere else and wasn't
 * over yet: the computer it left has only to come back to end that one. One that began after the last had ended is a
 * start somewhere else, and no move.
 */
export function movesOf<S extends Moving>(
  sessions: readonly S[],
  nameOf: (s: S) => string | null,
): ReadonlyMap<string, Moved> {
  const moves = new Map<string, Moved>();
  const byStart = sessions.toSorted((a, b) => a.startedAt - b.startedAt);
  byStart.forEach((s, i) => {
    const before = byStart[i - 1];
    if (before === undefined || before.runner === s.runner) return;
    const wasOver =
      before.endedAt !== null &&
      before.endedAt <= s.startedAt &&
      before.stopCause !== "moved";
    if (!wasOver)
      moves.set(s.id, {
        left: before.id,
        from: nameOf(before),
        to: nameOf(s),
      });
  });
  return moves;
}

/**
 * "Moved from sams-laptop, which was offline, to sams-desk". `offline`: that's why it moved. The time beside it is the
 * move's, so it never says when the computer went. Null where neither has a name.
 */
export function movedWords(
  { from, to }: Moved,
  offline: boolean,
): string | null {
  if (from !== null)
    return `Moved ${to === null ? "off" : "from"} ${from}${offline ? ", which was offline" : ""}${to === null ? "" : `${offline ? "," : ""} to ${to}`}`;
  return to === null
    ? null
    : `Moved to ${to}${offline ? ", since its computer was offline" : ""}`;
}
