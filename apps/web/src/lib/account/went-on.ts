// What an agent's history says as one session ends for another (githost/githost#981): somebody who restarted their agent
// wants to know whether it still knows what it was doing, so the new session says whether its conversation went on.
import type { AgentSession } from "../sessions";
import { freshWords } from "./agent-state.ts";

type Following = Pick<
  AgentSession,
  "id" | "renews" | "resumes" | "resumed" | "freshWhy"
>;

/** What the history says of one session, where there's more to say than that it started or ended. */
export interface WentOn {
  /** As it started. */
  readonly began?: string | undefined;
  /** Why its conversation is a new one, where it was to go on with the last. */
  readonly why?: string | undefined;
  /** As it ended for the one that renewed it. That one may not have started: its own line says so. */
  readonly ended?: string | undefined;
}

function beganOf(s: Following): Pick<WentOn, "began" | "why"> {
  if (s.resumes === null)
    return s.renews === null ? {} : { began: "Began a new conversation" };
  // Not known until it's up.
  if (s.resumed === null) return {};
  return s.resumed
    ? { began: "Started again, with the same conversation" }
    : {
        began: "Began a new conversation",
        why: `It couldn't go on with the last one${s.freshWhy === null ? "" : `: ${freshWords(s.freshWhy)}`}`,
      };
}

/** Each of `sessions` (newest first), by id. */
export function wentOnOf(
  sessions: readonly Following[],
): ReadonlyMap<string, WentOn> {
  return new Map(
    sessions.map((s) => {
      const next = sessions.find((x) => x.renews === s.id);
      const ended =
        next === undefined
          ? undefined
          : next.resumes === null
            ? "Ended for a fresh session"
            : "Ended for a restart";
      return [s.id, { ...beganOf(s), ended }];
    }),
  );
}
