// The agents the viewer leads directly, as Home shows them, with no reads (./agents.ts reads): each with
// its newest words, the goal it was set, and why it isn't working where it has stopped.
import type { Listing } from "@githost/repo/tenant";
import { conditionOf } from "../account/condition.ts";
import { goalOfKey, type Goal } from "../goal.ts";
import type { AgentSaid } from "./agents.ts";

/** The agents Home shows of those the viewer leads: the rest are on the Agents page. */
export const LED_SHOWN = 6;

/** The goal an agent was set: its sentence, or the issue its session is on. */
export interface LedGoal {
  readonly goal: Goal;
  /** It says it's done and nobody has answered, or somebody said it is. */
  readonly state: "open" | "says_done" | "done";
}

export interface LedAgent extends AgentSaid {
  /** When it last spoke, or was made where it never has: the order they're shown in. */
  readonly saidAt: number;
  /** Null where it has none, or the viewer may not read it. */
  readonly goal: LedGoal | null;
  /** It isn't working, and why: shown in place of its last words, which aren't current. */
  readonly stopped: {
    readonly why: string;
    /** Someone stopped it: a choice, and nothing gone wrong. */
    readonly chosen: boolean;
    readonly since: number | null;
  } | null;
}

function goalOf(a: Listing.Listed): LedGoal | null {
  const h = a.held;
  if (h !== null && h.state !== "cleared")
    return {
      goal: { text: h.sentence },
      state: h.state === "says_done" || h.state === "done" ? h.state : "open",
    };
  const goal = a.goal === null ? undefined : goalOfKey(a.goal);
  return goal === undefined ? null : { goal, state: "open" };
}

function stoppedOf(a: Listing.Listed): LedAgent["stopped"] {
  const c = conditionOf(a);
  return c.why === null || c.state === "unheard"
    ? null
    : { why: c.why, chosen: c.chosen, since: c.since };
}

/** Each owner's, as one list: whoever spoke last first, at most LED_SHOWN, and whether there are more. */
export function ledOf(pages: readonly Listing.Led[]): {
  readonly agents: readonly LedAgent[];
  readonly more: boolean;
} {
  const all = pages
    .flatMap((p) => p.agents)
    .map((a): LedAgent => {
      const st = a.status;
      return {
        agentId: a.accountId,
        said:
          st === null || st.text === ""
            ? null
            : { text: st.text, at: st.at, issue: st.issue },
        saidAt: a.saidAt,
        goal: goalOf(a),
        stopped: stoppedOf(a),
      };
    })
    .sort((a, b) =>
      a.saidAt === b.saidAt ? b.agentId - a.agentId : b.saidAt - a.saidAt,
    );
  return {
    agents: all.slice(0, LED_SHOWN),
    more: all.length > LED_SHOWN || pages.some((p) => p.more),
  };
}
